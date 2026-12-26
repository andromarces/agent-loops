// A forced transcript write keeps its content against an earlier or later asynchronous write.
import { renameSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removeSessionRecord } from "../../src/lib/session-record.mjs";
import { createTranscriptWriter } from "../../src/lib/transcript.mjs";
import { removePath } from "../fs-helpers.mjs";

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual();
  return { ...actual, rename: vi.fn(actual.rename), writeFile: vi.fn(actual.writeFile) };
});
vi.mock("../../src/lib/session-record.mjs", async (importActual) => {
  const actual = await importActual();
  return { ...actual, removeSessionRecord: vi.fn(actual.removeSessionRecord) };
});

const realRename = vi.mocked(rename).getMockImplementation();
const realWriteFile = vi.mocked(writeFile).getMockImplementation();
const realRenameSync = vi.mocked(renameSync).getMockImplementation();
const realRemoveSessionRecord = vi.mocked(removeSessionRecord).getMockImplementation();

let dir;
let path;
let writer;
let logs;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcript-forced-"));
  path = join(dir, "t.json");
  writer = createTranscriptWriter({
    options: { transcript: path, testCmd: null, compareHead: null, mode: null },
    roles: {},
    events: [],
    reviewerSandbox: null,
  });
  logs = ["error", "warn"].map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
});

afterEach(async () => {
  // `mockReset` also drops a one-shot implementation that no call used.
  vi.mocked(rename).mockReset().mockImplementation(realRename);
  vi.mocked(writeFile).mockReset().mockImplementation(realWriteFile);
  vi.mocked(renameSync).mockReset().mockImplementation(realRenameSync);
  vi.mocked(removeSessionRecord).mockReset().mockImplementation(realRemoveSessionRecord);
  for (const log of logs) log.mockRestore();
  await removePath(dir);
});

const logged = () => logs.flatMap((log) => log.mock.calls.map((call) => call.join(" ")));

const expectForcedContent = async () => {
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
    exitCode: 130,
    error: "Interrupted by SIGINT",
  });
  expect(await readdir(dir)).toEqual(["t.json"]);
};

/** Waits for a mock to reach `gate`. Fails when `pending` settles first. */
const reach = (gate, pending) => {
  const missed = (cause) => {
    throw new Error("the write settled before it reached the gate", { cause });
  };
  return Promise.race([gate, pending.then(() => missed(), missed)]);
};

/** Makes the next synchronous rename fail with `code`, then runs `after` on a later turn. */
const refuseNextRename = (code, after = () => {}) => {
  vi.mocked(renameSync).mockImplementationOnce(() => {
    setImmediate(after);
    throw Object.assign(new Error("rename refused"), { code });
  });
};

// Usefulness: verifies a write held before its rename leaves the cancel result, removes its temp
// file where the removal succeeds, reports no failure, and leaves the session record alone (#2618).
test("a write that reaches its rename after the forced write is skipped", async () => {
  const written = Promise.withResolvers();
  const gate = Promise.withResolvers();
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    await realWriteFile(...args);
    written.resolve();
    await gate.promise;
  });
  const pending = writer.writeTranscript();
  try {
    await reach(written.promise, pending);
    writer.writeOnForceExit();
  } finally {
    gate.resolve();
  }
  await pending;
  await expectForcedContent();
  expect(logged()).toEqual([]);
  expect(removeSessionRecord).not.toHaveBeenCalled();
});

// Usefulness: verifies no transcript rename is left to the OS, which could finish it after the
// forced write (#2618).
test("no transcript rename is in flight when the forced write runs", async () => {
  const called = Promise.withResolvers();
  const gate = Promise.withResolvers();
  vi.mocked(rename).mockImplementation(async (...args) => {
    called.resolve();
    await gate.promise;
    return realRename(...args);
  });
  const pending = writer.writeTranscript();
  try {
    // Not reaching the gate is the pass case, so the settled write ends this wait with no failure.
    await Promise.race([pending, called.promise]);
    writer.writeOnForceExit();
  } finally {
    gate.resolve();
  }
  await pending;
  await expectForcedContent();
});

// Usefulness: verifies each rename retry honors the forced write, not only the first attempt, and
// that the skip is not a strict failure (#2618).
test("a rename retry after the forced write is skipped", async () => {
  refuseNextRename("EPERM", () => writer.writeOnForceExit());
  await writer.writeTranscript({ strict: true });
  await expectForcedContent();
  expect(logged()).toEqual([]);
});

// Usefulness: verifies the transcript rename keeps the Windows retry, and a real failure still
// throws with `strict` and removes its temp file (#2618).
test("with no forced write a refused rename is retried and a real failure throws", async () => {
  refuseNextRename("EPERM");
  await writer.writeTranscript({ strict: true });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ exitCode: 1 });

  refuseNextRename("EXDEV");
  await expect(writer.writeTranscript({ strict: true })).rejects.toMatchObject({ code: "EXDEV" });
  expect(await readdir(dir)).toEqual(["t.json"]);
});

// Usefulness: verifies a later save, such as a queued one, cannot replace the cancel result (#2618).
test("a write that starts after the forced write leaves the forced content", async () => {
  writer.writeOnForceExit();
  writer.data.exitCode = 1;
  writer.data.error = "a later result";
  await writer.writeTranscript({ strict: true });
  await expectForcedContent();
});
