// Input-size limits at the prompt, envelope, and file-payload boundaries (ADR 0391).
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.mjs";
import { MAX_ENTRIES } from "./evidence/entry-report.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";

export const MAX_OPERATOR_BYTES = 65_536;
export const MAX_CHILD_BYTES = 16_384;
export const MAX_LIST_ENTRIES = MAX_ENTRIES;

export const EXCERPT_CUT_MARK = "\n\u2026[excerpt cut]";
export const NO_EXCERPT_FILE_MESSAGE = "No file holds the full text.";

const REDACTION_MARKER = /\[redacted:[^\]]*\]|\[\*\]/g;

/** UTF-8 byte length of a string. */
export function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

/** The refusal text for an operator field over the limit, or null. */
export function operatorSizeRefusal(field, text, limit = MAX_OPERATOR_BYTES) {
  const bytes = utf8Bytes(text);
  return bytes > limit ? `${field} is ${bytes} UTF-8 bytes, over the ${limit}-byte limit.` : null;
}

/** Throws the caller's error for an operator field over the limit. Never quotes the text. */
export function assertOperatorSize(field, text, error = (message) => new Error(message)) {
  const refusal = operatorSizeRefusal(field, text);
  if (refusal !== null) throw error(refusal);
}

// The largest prefix of text that fits maxBytes and stays on a code point and a marker boundary.
function safePrefix(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const markers = [];
  for (const match of text.matchAll(REDACTION_MARKER)) {
    markers.push([match.index, match.index + match[0].length]);
  }
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  for (const [start, finish] of markers) {
    if (end > start && end < finish) {
      end = start;
      break;
    }
  }
  return text.slice(0, end);
}

// Cuts text to at most maxBytes including the cut mark, without splitting a marker or character.
export function cutText(text, maxBytes = MAX_CHILD_BYTES) {
  const markBytes = utf8Bytes(EXCERPT_CUT_MARK);
  if (utf8Bytes(text) <= maxBytes) return text;
  if (maxBytes <= markBytes) return safePrefix(EXCERPT_CUT_MARK, maxBytes);
  return `${safePrefix(text, maxBytes - markBytes)}${EXCERPT_CUT_MARK}`;
}

function redactDeep(value) {
  if (typeof value === "string") return redactAndClean(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  }
  return value;
}

function reportFits(report) {
  return utf8Bytes(JSON.stringify(report));
}

// Shortens the longest string fields first, keeping blockers and deferred whole while other fields can shrink.
function excerptReportObject(redacted, limit) {
  const excerpt = { ...redacted };
  const keys = Object.keys(excerpt).filter((key) => typeof excerpt[key] === "string");
  const late = new Set(["blockers", "deferred"]);
  const stripMark = (value) =>
    value.endsWith(EXCERPT_CUT_MARK) ? value.slice(0, -EXCERPT_CUT_MARK.length) : value;
  const minimal = (key) => excerpt[key] === EXCERPT_CUT_MARK;
  for (let guard = 0; utf8Bytes(JSON.stringify(excerpt)) > limit && guard < 10_000; guard += 1) {
    const excess = utf8Bytes(JSON.stringify(excerpt)) - limit;
    let candidates = keys.filter((key) => !late.has(key) && !minimal(key));
    if (candidates.length === 0) candidates = keys.filter((key) => !minimal(key));
    if (candidates.length === 0) break;
    let chosen = candidates[0];
    for (const key of candidates) {
      if (utf8Bytes(excerpt[key]) > utf8Bytes(excerpt[chosen])) chosen = key;
    }
    const value = stripMark(excerpt[chosen]);
    const markBytes = utf8Bytes(EXCERPT_CUT_MARK);
    const currentBytes = utf8Bytes(excerpt[chosen]);
    const keep = Math.max(0, currentBytes - excess - markBytes);
    const next =
      keep === 0
        ? EXCERPT_CUT_MARK
        : `${safePrefix(value, Math.min(keep, utf8Bytes(value)))}${EXCERPT_CUT_MARK}`;
    if (utf8Bytes(next) >= currentBytes) {
      const shorter = safePrefix(value, Math.max(0, utf8Bytes(value) - 1));
      excerpt[chosen] = shorter === "" ? EXCERPT_CUT_MARK : `${shorter}${EXCERPT_CUT_MARK}`;
    } else {
      excerpt[chosen] = next;
    }
  }
  return excerpt;
}

/** Builds the conditional excerpt descriptor beside a payload text. */
export function excerptDescriptor(bytes, path) {
  return path === null ? { bytes, path: null, message: NO_EXCERPT_FILE_MESSAGE } : { bytes, path };
}

/** Pure report limiter. Returns the full redacted JSON text only when an excerpt is needed. */
export function planChildReport({ report, limit = MAX_CHILD_BYTES }) {
  if (report === null || report === undefined) {
    return { report, excerptNeeded: false, fullText: null, fullBytes: null };
  }
  if (reportFits(report) <= limit) {
    return { report, excerptNeeded: false, fullText: null, fullBytes: null };
  }
  const redacted = redactDeep(report);
  const redactedText = JSON.stringify(redacted);
  const redactedBytes = utf8Bytes(redactedText);
  if (redactedBytes <= limit) {
    return { report: redacted, excerptNeeded: false, fullText: null, fullBytes: null };
  }
  return {
    report: excerptReportObject(redacted, limit),
    excerptNeeded: true,
    fullText: redactedText,
    fullBytes: redactedBytes,
  };
}

/** Pure raw-text limiter. Returns the full redacted text only when an excerpt is needed. */
export function planChildRaw({ text, limit = MAX_CHILD_BYTES }) {
  if (typeof text !== "string")
    return { text, excerptNeeded: false, fullText: null, fullBytes: null };
  if (utf8Bytes(text) <= limit) {
    return { text, excerptNeeded: false, fullText: null, fullBytes: null };
  }
  const redacted = redactAndClean(text);
  const redactedBytes = utf8Bytes(redacted);
  if (redactedBytes <= limit) {
    return { text: redacted, excerptNeeded: false, fullText: null, fullBytes: null };
  }
  return {
    text: cutText(redacted, limit),
    excerptNeeded: true,
    fullText: redacted,
    fullBytes: redactedBytes,
  };
}

/**
 * Limits a report object at the payload boundary. A report under the limit is returned unchanged.
 * Over the limit it is redacted by string field, then sent whole when that fits. Otherwise the full
 * redacted JSON goes to the excerpt writer and the report becomes a valid excerpt object.
 * @param {{ report: object | null, limit?: number, writeExcerpt?: (kind: string, text: string) => Promise<{ path: string } | null>, kind?: string }} options
 */
export async function limitChildReport({
  report,
  limit = MAX_CHILD_BYTES,
  writeExcerpt = null,
  kind = "report",
}) {
  const plan = planChildReport({ report, limit });
  if (!plan.excerptNeeded) return { report: plan.report, excerpt: null };
  const written = writeExcerpt ? await writeExcerpt(kind, plan.fullText) : null;
  return {
    report: plan.report,
    excerpt: excerptDescriptor(plan.fullBytes, written?.path ?? null),
  };
}

/**
 * Limits raw child text at the payload boundary. Text under the limit is returned unchanged.
 * Over the limit it is redacted, sent whole when that fits, else cut after the full redacted text
 * goes to the excerpt writer.
 */
export async function limitChildRaw({
  text,
  limit = MAX_CHILD_BYTES,
  writeExcerpt = null,
  kind = "raw",
}) {
  const plan = planChildRaw({ text, limit });
  if (!plan.excerptNeeded) return { text: plan.text, excerpt: null };
  const written = writeExcerpt ? await writeExcerpt(kind, plan.fullText) : null;
  return {
    text: plan.text,
    excerpt: excerptDescriptor(plan.fullBytes, written?.path ?? null),
  };
}

/**
 * Limits a checkpoint lastReport payload. An unchanged report under the limit is returned as is.
 * Over the limit it follows the report rules and names its excerpt in a sibling field.
 */
export async function limitCheckpointReport({
  report,
  limit = MAX_CHILD_BYTES,
  writeExcerpt = null,
}) {
  return limitChildReport({ report, limit, writeExcerpt, kind: "lastReport" });
}

// Priority entries that need action stay visible in a cut sharedGitChanged list.
export function isPrioritySharedGitItem(name) {
  const lower = String(name).toLowerCase();
  if (lower === "core.bare" || lower === "core.worktree" || lower === "core.hookspath") return true;
  if (
    lower === "commit.gpgsign" ||
    lower === "tag.gpgsign" ||
    lower === "user.useconfigonly" ||
    lower.endsWith("signingkey")
  ) {
    return true;
  }
  return ["user.", "author.", "committer.", "gpg."].some((prefix) => lower.startsWith(prefix));
}

/**
 * Caps a list at MAX_LIST_ENTRIES. Entries for which priority returns true come first when the list
 * is cut. The result carries count only when entries were cut, so a short list stays identical.
 */
export function capList(values, priority = () => false) {
  const list = [...values];
  if (list.length <= MAX_LIST_ENTRIES) return { values: list, count: null };
  const first = [];
  const rest = [];
  for (const value of list) (priority(value) ? first : rest).push(value);
  return { values: [...first, ...rest].slice(0, MAX_LIST_ENTRIES), count: list.length };
}

/** Adds the sharedGitChanged cap and count to a payload, leaving a short field identical. */
export function capSharedGitField(payload) {
  if (!Array.isArray(payload.sharedGitChanged)) return payload;
  const { values, count } = capList(payload.sharedGitChanged, isPrioritySharedGitItem);
  if (count === null) return payload;
  return { ...payload, sharedGitChanged: values, sharedGitChangedCount: count };
}

/** Caps the copied, existing, and skipped lists of a localFiles object, adding counts only when cut. */
export function capLocalFiles(localFiles) {
  if (!localFiles) return localFiles;
  const capped = {};
  for (const key of ["copied", "existing", "skipped"]) {
    if (!Array.isArray(localFiles[key])) {
      if (key in localFiles) capped[key] = localFiles[key];
      continue;
    }
    const { values, count } = capList(localFiles[key]);
    capped[key] = values;
    if (count !== null) capped[`${key}Count`] = count;
  }
  return capped;
}

/**
 * Caps reported localFilesDiffer entries. The unknown entries come first when cut, because they
 * appear once only on the init envelope (ADR 0277).
 */
export function capLocalFileChanges(changes) {
  const list = [...changes];
  if (list.length <= MAX_LIST_ENTRIES) return { values: list, count: null };
  const unknown = list.filter((entry) => entry.changed === "unknown");
  const known = list.filter((entry) => entry.changed !== "unknown");
  return { values: [...unknown, ...known].slice(0, MAX_LIST_ENTRIES), count: list.length };
}

/** True when a directory exists and holds at least one entry. */
export async function directoryHasEntries(dir) {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return false;
    const { readdir } = await import("node:fs/promises");
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Writes the full redacted text to a content-addressed file named by role, kind, and digest.
 * Equal content already at the path writes nothing; differing content is replaced atomically.
 * A failed write warns and returns null without failing the run.
 */
export async function writeExcerptFile({ dir, role, kind, text }) {
  const file = join(dir, `${role}-${kind}-${sha256(text)}.txt`);
  try {
    let existing = null;
    try {
      existing = await readFile(file, "utf8");
    } catch {
      existing = null;
    }
    if (existing === text) return { path: file };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, text, { mode: 0o600 });
    return { path: file };
  } catch (err) {
    logWarn(`${role}: the ${kind} excerpt file could not be written (${err?.code ?? "error"})`);
    return null;
  }
}

/** A writeExcerpt callback bound to one role and directory, or null for no writer. */
export function excerptWriter({ dir, role } = {}) {
  if (!dir || !role) return null;
  return (kind, text) => writeExcerptFile({ dir, role, kind, text });
}
