import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { symlinkOrSkip } from "../fs-helpers.mjs";
import {
  isInsideByIdentity,
  readReviewedRecord,
  readSessionRecord,
  removeReviewedRecord,
  removeSessionRecord,
  reviewedRecordPath,
  sessionRecordPath,
  writeReviewedRecord,
  writeSessionRecord,
} from "../../src/lib/session-record.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
let dir;
let transcript;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "session-record-")));
  transcript = join(dir, "run.json");
});

afterEach(async () => {
  await removeSessionRecord(transcript);
  await rm(dir, { recursive: true, force: true });
});

const NONCE = "33333333-3333-4333-8333-333333333333";

const fields = (extra = {}) => ({
  cwd: dir,
  runNonce: NONCE,
  transcriptSha256: "a".repeat(64),
  role: "reviewer",
  sessionId: ID,
  ...extra,
});

// Usefulness: verifies a record is read back only for the transcript state it was written for, and
// that removal leaves nothing to read (ADR 0027).
test("a record binds to one transcript digest and goes away on removal", async () => {
  await writeSessionRecord(transcript, fields());
  const bound = { digest: "a".repeat(64), cwd: dir, runNonce: NONCE };
  expect(await readSessionRecord(transcript, bound)).toEqual({ role: "reviewer", sessionId: ID });
  expect(await readSessionRecord(transcript, { ...bound, digest: "b".repeat(64) })).toBeNull();
  expect(await readSessionRecord(transcript, { ...bound, cwd: join(dir, "x") })).toBeNull();
  expect(await readSessionRecord(transcript, { ...bound, runNonce: ID })).toBeNull();
  expect(await readSessionRecord(transcript, { ...bound, runNonce: [NONCE] })).toBeNull();
  await removeSessionRecord(transcript);
  expect(await readSessionRecord(transcript, bound)).toBeNull();
});

// Usefulness: verifies a role that the loop never records is refused, so a crafted record cannot
// name the worker.
test("a record for a role other than the orchestrator or reviewer is refused", async () => {
  await writeSessionRecord(transcript, fields({ role: "worker" }));
  expect(
    await readSessionRecord(transcript, { digest: "a".repeat(64), cwd: dir, runNonce: NONCE }),
  ).toBeNull();
});

// Usefulness: verifies a path counts as inside a directory by file identity, so a symlink into the
// directory counts and a sibling does not.
test("isInsideByIdentity follows a symlink and rejects a sibling directory", async (ctx) => {
  const root = join(dir, "root");
  const sibling = join(dir, "sibling");
  await mkdir(join(root, "sub"), { recursive: true });
  await mkdir(sibling);
  await symlinkOrSkip(ctx, join(root, "sub"), join(dir, "link"));
  expect(await isInsideByIdentity(root, join(root, "sub", "run.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(dir, "link", "run.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(sibling, "run.json"))).toBe(false);
  expect(await isInsideByIdentity(root, join(root, "new", "deeper", "run.json"))).toBe(true);
});

// Usefulness: verifies a path behind a junction in the directory counts as inside even when the
// junction points outside, because Git for Windows follows the junction and lists the file as
// untracked (issue #613). A junction that points from outside into the directory still counts.
test("isInsideByIdentity counts a path behind a junction inside the directory, whatever its target", async (ctx) => {
  const root = join(dir, "root");
  const outside = join(dir, "outside");
  const target = join(root, "sub");
  await mkdir(target, { recursive: true });
  await mkdir(outside);
  await symlinkOrSkip(ctx, outside, join(root, "jn"), "junction");
  await symlinkOrSkip(ctx, target, join(dir, "jin"), "junction");
  // A junction exists on Windows only.
  if (process.platform !== "win32") ctx.skip();
  expect(await isInsideByIdentity(root, join(root, "jn", "t.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(dir, "jin", "t.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(outside, "t.json"))).toBe(false);
});

// Usefulness: verifies a file symlink counts as inside when its target or its path as written is inside.
test("isInsideByIdentity judges the target of a file symlink as well as the path as written", async (ctx) => {
  const root = join(dir, "root");
  const outside = join(dir, "outside");
  await mkdir(root);
  await mkdir(outside);
  await symlinkOrSkip(ctx, join(root, "t.json"), join(outside, "to-inside.json"));
  await symlinkOrSkip(ctx, join(outside, "t.json"), join(root, "to-outside.json"));
  expect(await isInsideByIdentity(root, join(outside, "to-inside.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(root, "to-outside.json"))).toBe(true);
  expect(await isInsideByIdentity(root, join(outside, "plain.json"))).toBe(false);
});

// Usefulness: verifies a link and its target share one session record path, so a read through the link finds the target's record.
test("a file symlink and its target share one session record path", async (ctx) => {
  await symlinkOrSkip(ctx, join(dir, "t.json"), join(dir, "link.json"));
  expect(await sessionRecordPath(join(dir, "link.json"))).toBe(
    await sessionRecordPath(join(dir, "t.json")),
  );
});

// Usefulness: verifies a path that was no link when its record was written does not accept that record once a link makes it name another file.
test("a record written for a plain path is not accepted once the path becomes a link", async (ctx) => {
  const path = join(dir, "link.json");
  const bound = { digest: "a".repeat(64), cwd: dir, runNonce: NONCE };
  await writeSessionRecord(path, fields());
  expect(await readSessionRecord(path, bound)).toEqual({ role: "reviewer", sessionId: ID });
  await symlinkOrSkip(ctx, join(dir, "other.json"), path);
  expect(await readSessionRecord(path, bound)).toBeNull();
  await rm(path);
  await removeSessionRecord(path);
});

// Usefulness: verifies a link retargeted after the write does not accept the record of its old target.
test("a record written through a link is not accepted once the link is retargeted", async (ctx) => {
  const path = join(dir, "link.json");
  const bound = { digest: "a".repeat(64), cwd: dir, runNonce: NONCE };
  await symlinkOrSkip(ctx, join(dir, "first.json"), path);
  await writeSessionRecord(path, fields());
  expect(await readSessionRecord(path, bound)).toEqual({ role: "reviewer", sessionId: ID });
  await rm(path);
  await symlinkOrSkip(ctx, join(dir, "second.json"), path);
  expect(await readSessionRecord(path, bound)).toBeNull();
  await removeSessionRecord(join(dir, "first.json"));
});

const bound = () => ({ digest: "a".repeat(64), cwd: dir, runNonce: NONCE });

// Usefulness: verifies #2644: the record gives back the prompt byte sum it was written with, and a
// record with no sum stays valid and returns no sum.
test("a record round-trips the prompt byte sum, and a record without one stays valid", async () => {
  for (const sessionPromptBytes of [0, 4321]) {
    await writeSessionRecord(transcript, fields({ sessionPromptBytes }));
    expect(await readSessionRecord(transcript, bound())).toEqual({
      role: "reviewer",
      sessionId: ID,
      sessionPromptBytes,
    });
  }
  for (const sessionPromptBytes of [undefined, -1, 1.5, "10", null, 2 ** 53]) {
    await writeSessionRecord(transcript, fields({ sessionPromptBytes }));
    expect(await readSessionRecord(transcript, bound())).toEqual({
      role: "reviewer",
      sessionId: ID,
    });
  }
});

// Usefulness: verifies #2644: a record whose sum has an invalid value is refused like any other bad
// shape, so it gives no id either.
test("a record with an invalid prompt byte sum is refused", async () => {
  await writeSessionRecord(transcript, fields());
  const path = await sessionRecordPath(transcript);
  const record = JSON.parse(await readFile(path, "utf8"));
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const value of ["-1", "1.5", '"10"', "null", "9007199254740992"]) {
      await writeFile(
        path,
        `${JSON.stringify(record).slice(0, -1)},"sessionPromptBytes":${value}}`,
      );
      expect(await readSessionRecord(transcript, bound()), value).toBeNull();
      expect(warn.mock.lastCall.join(" "), value).toContain("has an unexpected shape");
    }
  } finally {
    warn.mockRestore();
  }
});
// Usefulness: verifies the orchestrator compaction mark persists in the session record with boolean validation.
test("a session record carries the orchestrator compaction mark and refuses a non-boolean", async () => {
  const bound = () => ({ digest: "a".repeat(64), cwd: dir, runNonce: NONCE });
  await writeSessionRecord(transcript, fields({ compactedInstructionsPending: true }));
  expect(await readSessionRecord(transcript, bound())).toEqual({
    role: "reviewer",
    sessionId: ID,
    compactedInstructionsPending: true,
  });
  const path = await sessionRecordPath(transcript);
  const record = JSON.parse(await readFile(path, "utf8"));
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const value of ['"yes"', "1", "null"]) {
      await writeFile(
        path,
        `${JSON.stringify(record).slice(0, -1)},"compactedInstructionsPending":${value}}`,
      );
      expect(await readSessionRecord(transcript, bound()), value).toBeNull();
      expect(warn.mock.lastCall.join(" "), value).toContain("has an unexpected shape");
    }
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: requirement #2722 record reads: only a private regular file in the size bound is used.
test("a reviewed record is private, and a symlink or an oversized file is ignored", async (ctx) => {
  await writeReviewedRecord(dir, "fake", ID, "text");
  const file = reviewedRecordPath("fake", ID);
  expect(await readReviewedRecord(dir, "fake", ID)).toBe("text");
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  await writeFile(file, "x".repeat(16 * 1024 * 1024 + 1));
  expect(await readReviewedRecord(dir, "fake", ID)).toBeNull();

  await removeReviewedRecord(dir, "fake", ID);
  expect(await readReviewedRecord(dir, "fake", ID)).toBeNull();
  await writeFile(join(dir, "other"), "text");
  await symlinkOrSkip(ctx, join(dir, "other"), file);
  expect(await readReviewedRecord(dir, "fake", ID)).toBeNull();
  await removeReviewedRecord(dir, "fake", ID);
});
