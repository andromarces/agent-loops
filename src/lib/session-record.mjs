import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath, fileIdentity } from "./canonical-path.mjs";
import { sha256 } from "./hash.mjs";
import { rootPath } from "./root-pins.mjs";
import { isJsonObject } from "./json.mjs";
import { logWarn } from "./log.mjs";
import { resolveWriteTarget, writeFileAtomic } from "./atomic-write.mjs";

// A session record keeps the pre-assigned session id of a Claude first turn outside the work tree.
// It serves a headless run whose transcript sits inside the tree (ADR 0027). The mutation check
// covers every work tree file on an orchestrator or reviewer turn, so the loop cannot write the
// transcript there. The record is untrusted input. It holds the id, unconfirmed mark, pending-rules
// mark, and compacted instructions mark. It also holds the prompt byte sum and fields that bind it
// to one transcript state.

const identity = (path) =>
  stat(path, { bigint: true }).then(
    (info) => fileIdentity(info),
    () => null,
  );

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLES = ["orchestrator", "reviewer"];
const FIELDS = [
  "cwd",
  "role",
  "runNonce",
  "sessionId",
  "sessionUnconfirmed",
  "transcript",
  "transcriptSha256",
  "version",
];
const PENDING_FIELD = "pendingFullRules";
const COMPACTED_FIELD = "compactedInstructionsPending";
const BYTES_FIELD = "sessionPromptBytes";
const OPTIONAL_FIELDS = [PENDING_FIELD, COMPACTED_FIELD, BYTES_FIELD];
const MAX_BYTES = 4096;
const isByteSum = (value) => Number.isSafeInteger(value) && value >= 0;
// A test on a non-string value would coerce it, so an array that holds a UUID would pass.
export const isUuid = (value) => typeof value === "string" && UUID.test(value);

/**
 * True when `path` is inside the directory `root`. The test compares file identity (device and
 * inode) along the ancestors of the real path and along the ancestors of the path as written, so a
 * case alias, a symlink, and a directory inside a submodule all count as inside, which a comparison
 * of path text would miss. The path as written also catches a Windows junction inside the tree that
 * points outside it: the real path is outside, but Git follows the junction and lists the file.
 * The write target of a file symlink counts too, because the write lands there.
 */
export async function isInsideByIdentity(root, path) {
  const rootId = await identity(root);
  const target = await resolveWriteTarget(path).catch(() => resolve(path));
  for (const start of [
    await canonicalPath(dirname(path)),
    dirname(resolve(path)),
    dirname(target),
  ]) {
    for (let dir = start; ; dir = dirname(dir)) {
      const id = await identity(dir);
      if (id !== null && id === rootId) return true;
      if (dirname(dir) === dir) break;
    }
  }
  return false;
}

// The key names one transcript by the identity of the directory and the lowercase file name of its
// write target, so a case alias of the path and a file symlink to it find the same record.
async function recordKey(transcript) {
  const target = await resolveWriteTarget(transcript).catch(() => resolve(transcript));
  const dir = await canonicalPath(dirname(target));
  const where = (await identity(dir)) ?? dir;
  return sha256(`${where}\0${basename(target).toLowerCase()}`).slice(0, 32);
}

/** The path of the record of one transcript file. */
export async function sessionRecordPath(transcript) {
  return recordPath(await recordKey(transcript));
}

/**
 * The directory of all session records: `AGENT_LOOP_SESSION_RECORDS_ROOT`, else
 * `<os tmpdir>/agent-loops/session-records`.
 */
export const sessionRecordsRoot = () => rootPath("sessionRecords");

function recordPath(key) {
  return join(sessionRecordsRoot(), `${key}.json`);
}

/**
 * Replaces the record of `transcript`, atomically. `runNonce` is a random value of this run, which
 * the transcript file also holds. `transcriptSha256` is the digest of the transcript file that the
 * loop wrote last. Together they bind the record to one run and one state of the file. A
 * `sessionPromptBytes` that is not a non-negative safe integer is left out.
 * @param {string} transcript
 * @param {{ cwd: string, runNonce: string, transcriptSha256: string, role: string, sessionId: string, pendingFullRules?: boolean, compactedInstructionsPending?: boolean, sessionPromptBytes?: number }} fields
 */
export async function writeSessionRecord(
  transcript,
  {
    cwd,
    runNonce,
    transcriptSha256,
    role,
    sessionId,
    pendingFullRules = false,
    compactedInstructionsPending = false,
    sessionPromptBytes,
  },
) {
  const key = await recordKey(transcript);
  const file = recordPath(key);
  const record = {
    version: 1,
    transcript: key,
    cwd,
    runNonce,
    transcriptSha256,
    role,
    sessionId,
    sessionUnconfirmed: true,
    ...(pendingFullRules ? { [PENDING_FIELD]: true } : {}),
    ...(compactedInstructionsPending ? { [COMPACTED_FIELD]: true } : {}),
    ...(isByteSum(sessionPromptBytes) ? { [BYTES_FIELD]: sessionPromptBytes } : {}),
  };
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, JSON.stringify(record));
}

/** Removes the record of `transcript`. A failure is ignored: a stale record never binds. */
export async function removeSessionRecord(transcript) {
  await rm(await sessionRecordPath(transcript), { force: true }).catch(() => {});
}

/**
 * The role and session id of the record of `transcript`, or null. The record counts only when all
 * of these hold: it is a small regular file of the current user, it has only the fields of
 * `writeSessionRecord`, each optional one absent or present, with values of the right form, it
 * names this transcript, `cwd`, and `runNonce`, and its digest equals `digest`, the digest of the
 * transcript bytes now. A later transcript write changes the digest, so a stale record never binds,
 * whatever the file times are.
 * A record that fails any other test is refused with a warning.
 * @param {string} transcript
 * @param {{ digest: string, cwd: string, runNonce: unknown }} bound
 * @returns {Promise<{ role: string, sessionId: string, pendingFullRules?: true, compactedInstructionsPending?: true, sessionPromptBytes?: number } | null>}
 */
export async function readSessionRecord(transcript, { digest, cwd, runNonce }) {
  let file;
  let text;
  try {
    file = await sessionRecordPath(transcript);
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_BYTES) return refuse(file, "not a small regular file");
    if (process.getuid && info.uid !== process.getuid())
      return refuse(file, "not owned by the user");
    text = await readFile(file, "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? null : refuse(file, "unreadable");
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return refuse(file, "not valid JSON");
  }
  let shaped = false;
  if (isJsonObject(record)) {
    const keys = Object.keys(record).sort();
    const baseKeys = keys.filter((key) => !OPTIONAL_FIELDS.includes(key));
    shaped =
      baseKeys.join() === FIELDS.join() &&
      (!Object.hasOwn(record, PENDING_FIELD) || typeof record[PENDING_FIELD] === "boolean") &&
      (!Object.hasOwn(record, COMPACTED_FIELD) || typeof record[COMPACTED_FIELD] === "boolean") &&
      (!Object.hasOwn(record, BYTES_FIELD) || isByteSum(record[BYTES_FIELD])) &&
      record.version === 1 &&
      ROLES.includes(record.role) &&
      isUuid(record.sessionId) &&
      isUuid(record.runNonce) &&
      record.sessionUnconfirmed === true;
  }
  if (!shaped) return refuse(file, "has an unexpected shape");
  // Recomputed after the read: a link or directory swap since the path lookup changes the key.
  if (
    record.transcript !== (await recordKey(transcript)) ||
    record.cwd !== cwd ||
    record.runNonce !== runNonce
  ) {
    return refuse(file, "belongs to another transcript, work tree, or run");
  }
  return record.transcriptSha256 === digest
    ? {
        role: record.role,
        sessionId: record.sessionId,
        ...(record.pendingFullRules === true ? { pendingFullRules: true } : {}),
        ...(record.compactedInstructionsPending === true
          ? { compactedInstructionsPending: true }
          : {}),
        ...(Object.hasOwn(record, BYTES_FIELD) ? { [BYTES_FIELD]: record[BYTES_FIELD] } : {}),
      }
    : null;
}

// A reviewed record holds the baseline or the null-report marker of one reviewer session (ADR 0416).
// It shares the directory of the session records. A turn that records neither removes or empties it,
// and no age prunes it.
const MAX_REVIEWED_BYTES = 16 * 1024 * 1024;

/** The path of the reviewed record of one session. */
export const reviewedRecordPath = (kind, sessionId) =>
  join(sessionRecordsRoot(), `reviewed-${sha256(`${kind}\0${sessionId}`).slice(0, 32)}.json`);

// The one guard before each read, removal, emptying, and write of a reviewed record. It gives null
// when the record is inside the work tree `root`. `info` is the stat of the path itself, so it names
// a symbolic link as a link. It is null for no file.
async function guardReviewedRecord(root, kind, sessionId) {
  const file = reviewedRecordPath(kind, sessionId);
  if (await isInsideByIdentity(root, file)) return null;
  try {
    return { file, info: await lstat(file) };
  } catch (err) {
    if (err?.code === "ENOENT") return { file, info: null };
    throw err;
  }
}

/** The text of the reviewed record of one session, or null when none is readable. */
export async function readReviewedRecord(root, kind, sessionId) {
  try {
    const record = await guardReviewedRecord(root, kind, sessionId);
    if (!record?.info) return null;
    const { file, info } = record;
    if (!info.isFile() || info.size > MAX_REVIEWED_BYTES) {
      return refuse(file, "not a regular file in the size bound");
    }
    if (process.getuid && info.uid !== process.getuid())
      return refuse(file, "not owned by the user");
    return await readFile(file, "utf8");
  } catch {
    return refuse(reviewedRecordPath(kind, sessionId), "unreadable");
  }
}

/**
 * Replaces the reviewed record of one session, where the guard allows one. It throws for a symbolic
 * link at the record path, so no write follows the link.
 */
export async function writeReviewedRecord(root, kind, sessionId, text) {
  const record = await guardReviewedRecord(root, kind, sessionId);
  if (!record) return;
  if (record.info?.isSymbolicLink()) throw new Error("the record path is a symbolic link");
  await mkdir(dirname(record.file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(record.file, text, { mode: 0o600 });
}

/**
 * Removes the reviewed record of one session, or empties the file where the removal fails. An empty
 * record is malformed. It returns the removal error after an emptying, and throws when the emptying
 * fails too. A missing record is no failure.
 */
export async function removeReviewedRecord(root, kind, sessionId) {
  const record = await guardReviewedRecord(root, kind, sessionId);
  if (!record) return null;
  try {
    await rm(record.file, { force: true });
    return null;
  } catch (err) {
    // Only a regular file is emptied, and `O_NOFOLLOW` refuses a link that replaced it.
    if (!record.info?.isFile()) throw err;
    // Windows refuses `O_TRUNC` without `O_CREAT`, so the handle truncates the existing file.
    const handle = await open(record.file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      await handle.truncate(0);
    } finally {
      await handle.close();
    }
    return err;
  }
}

function refuse(file, reason) {
  logWarn(`The session record ${file} is ignored: it is ${reason}.`);
  return null;
}
