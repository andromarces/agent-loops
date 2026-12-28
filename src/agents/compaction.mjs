import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

/**
 * Reads the JSON lines of a regular file from `startOffset`, passing each parsed object to `visit`.
 * Malformed lines are skipped and passed to `onMalformed`. `visit` returns true to stop the scan. The file is never read into
 * one string. A non-regular file or a read error throws.
 * @param {string} path
 * @param {{ startOffset?: number, onMalformed?: () => void }} options
 * @param {(record: object, context: { newOnly: boolean }) => boolean | Promise<boolean>} visit
 * @returns {Promise<boolean>} true when `visit` stopped the scan
 */
export async function scanJsonLines(path, { startOffset = 0, onMalformed } = {}, visit) {
  const info = await lstat(path);
  if (!info.isFile()) {
    throw new Error("the rollout path is not a regular file");
  }
  const size = info.size;
  const newOnly = startOffset > 0 && startOffset <= size;
  const from = newOnly ? startOffset : 0;
  if (from === size && size > 0) return false;
  const stream = createReadStream(path, { start: from, encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        onMalformed?.();
        continue;
      }
      if (record === null || typeof record !== "object" || Array.isArray(record)) continue;
      if (await visit(record, { newOnly })) return true;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return false;
}

/**
 * Finds the Codex rollout file whose name ends with the exact thread id. Walks the sessions date
 * folders without following a symlink. Returns null when no regular file matches.
 * @param {string} codexHome
 * @param {string} threadId
 * @returns {Promise<string | null>}
 */
export async function findCodexRollout(codexHome, threadId) {
  if (typeof threadId !== "string" || threadId === "") return null;
  const suffix = `-${threadId}.jsonl`;
  const root = join(codexHome, "sessions");
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [dir, depth] = stack.pop();
    let info;
    try {
      info = await lstat(dir);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < 3) stack.push([full, depth + 1]);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(suffix)
      ) {
        return full;
      }
    }
  }
  return null;
}

/**
 * Reads a Codex rollout for a compaction record of the current turn. Returns true for one. Returns
 * false when the turn holds its completion record and no such record. Returns null when neither is
 * proven: no file, no completion record of this turn, or a line that does not parse. A read error
 * throws.
 * @param {{ path: string | null, turnStartedAt: number, startOffset: number }} options
 */
export async function rolloutCompactedThisTurn({ path, turnStartedAt, startOffset }) {
  if (path === null) return null;
  let completed = false;
  let malformed = false;
  const onMalformed = () => {
    malformed = true;
  };
  const compacted = await scanJsonLines(
    path,
    { startOffset, onMalformed },
    (record, { newOnly }) => {
      const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
      if (!newOnly && !(timestamp >= turnStartedAt)) return false;
      completed ||= record.type === "event_msg" && record.payload?.type === "task_complete";
      return record.type === "compacted";
    },
  );
  if (compacted) return true;
  return completed && !malformed ? false : null;
}

/**
 * Finds the saved Claude session file of `sessionId` under the projects folder. Returns null when
 * no regular file matches, and never follows a symlink.
 * @param {string} configDir
 * @param {string} sessionId
 * @returns {Promise<string | null>}
 */
export async function findClaudeSessionFile(configDir, sessionId) {
  if (
    typeof sessionId !== "string" ||
    sessionId === "" ||
    sessionId === "." ||
    sessionId === ".." ||
    /[\\/]/.test(sessionId)
  ) {
    return null;
  }
  const projects = join(configDir, "projects");
  let dirInfo;
  try {
    dirInfo = await lstat(projects);
  } catch {
    return null;
  }
  if (!dirInfo.isDirectory()) return null;
  let dirs;
  try {
    dirs = await readdir(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of dirs) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const file = join(projects, entry.name, `${sessionId}.jsonl`);
    try {
      if ((await lstat(file)).isFile()) return file;
    } catch {
      // Try the next project directory.
    }
  }
  return null;
}

/**
 * True when the saved Claude session file holds a compact_boundary record of this session since
 * `turnStartedAt`. A missing file or failed read returns false.
 * @param {{ configDir: string, sessionId: string, turnStartedAt: number }} options
 */
export async function claudeSessionCompactedSince({ configDir, sessionId, turnStartedAt }) {
  const file = await findClaudeSessionFile(configDir, sessionId);
  if (file === null) return false;
  try {
    return await scanJsonLines(file, {}, (record) => {
      if (record.type !== "system" || record.subtype !== "compact_boundary") return false;
      const id = record.sessionId ?? record.session_id;
      if (id !== sessionId) return false;
      if (record.isSidechain === true) return false;
      if (record.parent_tool_use_id !== undefined && record.parent_tool_use_id !== null) {
        return false;
      }
      const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
      return Number.isFinite(timestamp) && timestamp >= turnStartedAt;
    });
  } catch {
    return false;
  }
}
