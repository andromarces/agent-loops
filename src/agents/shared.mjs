import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { execFailureCause } from "../lib/exec.mjs";
import { oneLine } from "../lib/error-message.mjs";
import { redactEnvSecrets, redactTokenUrls, tokenUrlValues } from "../lib/redact.mjs";
import { hasExactReportRecordAttempt, hasReportRecordAttempt } from "../lib/report-record.mjs";

// A model id has no whitespace or control character, so a sentence or a blank is not one.
const MODEL_ID = /^[^\s\p{Cc}]+$/u;

/** The provider HTTP status that a capacity failure carries. */
export const CAPACITY_STATUS = 529;

/** The longest rate-limit wait in milliseconds that a turn waits out. */
export const RATE_LIMIT_RETRY_BOUND_MS = 300000;

/** The longest failure detail that an adapter reports. */
export const DETAIL_LIMIT = 500;

/** True for a model id: a non-empty string with no whitespace or control character. */
export function isModelId(value) {
  return typeof value === "string" && MODEL_ID.test(value);
}

const SESSION_HEAD_BYTES = 256 * 1024;

/**
 * Builds the `exec` options of one adapter turn from the turn `options`. An absent `env`,
 * `onTurnChild`, or `onTurnEndSurvivors` is omitted, so `exec` sees no key. `onTurnChild`
 * becomes `onSpawn`.
 */
export function turnExecOptions(
  { cwd, timeout, signal, role, env, onTurnChild, onTurnEndSurvivors },
  prompt,
) {
  return {
    cwd,
    input: prompt,
    timeout,
    signal,
    role,
    // On Windows, a timeout or a cancel of the turn runs the turn end step of `exec` (ADR 0352).
    windowsTurnEnd: true,
    ...(env && { env }),
    ...(onTurnChild && { onSpawn: onTurnChild }),
    ...(onTurnEndSurvivors && { onTurnEndSurvivors }),
  };
}

/**
 * Reads the first 256 KiB of a regular file in a real directory, or returns null for anything
 * else. Neither the directory nor the file is followed through a link, and a read error returns
 * null.
 */
export async function readSessionHead(dir, name) {
  const path = join(dir, name);
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile()) {
      return null;
    }
    // O_NOFOLLOW is undefined on Windows, where the lstat checks above are the guard.
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await file.stat()).isFile()) {
        return null;
      }
      const buffer = Buffer.alloc(SESSION_HEAD_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/**
 * Guards the resume of an unconfirmed pre-assigned id. When `state.sessionUnconfirmed` is set and
 * `holdsId(id)` is false, clears the mark and throws a `sessionMissing` error with `message`,
 * so the runtime reruns the turn as a first turn.
 * @param {object} state role state; mutated
 * @param {string | null | undefined} requestedId the id the turn resumes
 * @param {(id: string) => Promise<boolean>} holdsId adapter check that the CLI holds the session
 * @param {string} message text of the thrown error
 */
export async function requireHeldUnconfirmedSession(state, requestedId, holdsId, message) {
  if (requestedId && state.sessionUnconfirmed && !(await holdsId(requestedId))) {
    delete state.sessionUnconfirmed;
    throw Object.assign(new Error(message), { sessionMissing: true });
  }
}

/**
 * Sets `state.usage` to `usage`, or removes it when the CLI reported none (`undefined` or
 * `null`), so a turn that omits usage leaves no stale value behind. An empty object is kept.
 */
export function setUsageOrDelete(state, usage) {
  if (usage == null) {
    delete state.usage;
  } else {
    state.usage = usage;
  }
}

/**
 * Sets `state.usage.mainLoop` from one turn's usage, or removes `state.usage` when
 * the CLI reported none.
 * Any truthy value counts as usage; a caller with a narrower rule passes a filtered value.
 */
export function setMainLoopUsage(state, usage) {
  setUsageOrDelete(state, usage ? { mainLoop: usage } : undefined);
}

/**
 * Builds the error for a resumed CLI that returned a different session id.
 * @param {string} agent display name of the adapter, for example `Codex`
 * @param {string} idLabel name of the id in that CLI, for example `thread` or `session`
 * @param {string} expected session id the caller asked the CLI to resume
 * @param {string} received session id the CLI returned
 */
function resumeMismatchError(agent, idLabel, expected, received) {
  return new Error(
    [
      `${agent} did not resume the expected ${idLabel}.`,
      `Expected: ${expected}`,
      `Received: ${received}`,
    ].join("\n"),
  );
}

/**
 * Throws `resumeMismatchError` when a resumed turn returned a session id other than the expected one.
 * A falsy `expected` means a first turn, which has nothing to compare.
 */
export function assertResumedSession(agent, idLabel, expected, received) {
  if (expected && received !== expected) {
    throw resumeMismatchError(agent, idLabel, expected, received);
  }
}

/**
 * Keeps the session id a failed first turn reported, so the next turn resumes that session
 * and its edits instead of starting a new one. An id already on the state is never replaced
 * here, so a failed turn never changes a resumed session.
 */
export function keepFailedSessionId(state, id) {
  const kept = asSessionId(id);
  if (!state.sessionId && kept) {
    state.sessionId = kept;
  }
}

/**
 * Marks a failed resume whose session the CLI does not have, so the runtime can rerun the turn
 * as a first turn. The mark is narrow because a wrong mark reruns a real failure and can repeat
 * its edits: the process must exit 1 without a timeout, cancel, or signal, stdout must be the
 * empty string, and stderr must be the one line the CLI prints for the requested id, byte for
 * byte, followed by at most one line ending (LF or CRLF). That single line ending is the only
 * normalization. Leading or trailing spaces, blank lines, a second line, other text, or another
 * id leave the error unmarked.
 * Nothing is marked for a first turn, which has no session to lose.
 * @param {unknown} err the error `exec` threw
 * @param {string | null} requestedId session id the failed call asked the CLI to resume
 * @param {(id: string) => string} missingLine the CLI's stderr line for a missing session
 */
export function flagMissingSession(err, requestedId, missingLine) {
  if (requestedId && failedWithLine(err, missingLine(requestedId))) {
    err.sessionMissing = true;
  }
}

/**
 * True when a failed call exited 1 without a timeout, cancel, or signal, printed nothing on stdout,
 * and printed exactly `line` on stderr, followed by at most one line ending (LF or CRLF).
 * @param {unknown} err the error `exec` threw
 * @param {string} line the one stderr line to match, byte for byte
 */
export function failedWithLine(err, line) {
  if (!err || typeof err !== "object") {
    return false;
  }
  const exited =
    err.exitCode === 1 && !err.timedOut && !err.isCanceled && !err.isTerminated && !err.streamEnded;
  const stderr = typeof err.stderr === "string" ? err.stderr.replace(/\r?\n$/, "") : null;
  return exited && err.stdout === "" && stderr === line;
}

/**
 * True when `err` is missing, is not an object, timed out, was canceled, or ended on a signal.
 * A marker must not record a turn that failed for such a reason.
 * @param {unknown} err the error `exec` threw
 */
export function failedForAnotherReason(err) {
  return (
    !err ||
    typeof err !== "object" ||
    Boolean(err.timedOut) ||
    Boolean(err.isCanceled) ||
    Boolean(err.isTerminated)
  );
}

/**
 * Marks a failed turn as a provider capacity failure, so a parent can retry it without reading the
 * error text. A turn that timed out, was canceled, or ended on a signal fails for another reason,
 * so it is never marked. The caller names the terminal event that decides.
 * @param {unknown} err the error `exec` threw
 */
export function markCapacityFailure(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.transient = "capacity";
}

/**
 * Marks a failed turn as a dropped provider connection, so a parent can retry it without reading the
 * error text. A turn that timed out, was canceled, or ended on a signal fails for another reason,
 * so it is never marked. The caller names the terminal event that decides.
 * @param {unknown} err the error `exec` threw
 */
export function markConnectionFailure(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.transient = "connection";
}

/**
 * Marks a failed turn whose provider reported no route to the model, so a parent retries it
 * without reading the error text. The class is not a model refusal: a provider can report it for
 * a model that is still available. A turn that timed out, was canceled, or ended on a signal
 * fails for another reason, so it is never marked.
 * @param {unknown} err the error `exec` threw
 */
export function markNoRouteFailure(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.transient = "no-route";
}

/**
 * Marks a failed turn whose CLI account has no quota left. The mark is never `transient`, because
 * a retry cannot clear it. A turn that timed out, was canceled, or ended on a signal fails for
 * another reason, so it is never marked. The caller names the terminal event that decides.
 * @param {unknown} err the error `exec` threw
 */
export function markQuotaExhausted(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.quotaExhausted = true;
}

/**
 * Marks a turn that ended for a long rate-limit wait, with the ISO reset time. The caller owns
 * the early end that the runtime itself signaled, so this mark does not reject a cancel.
 * @param {unknown} err the error the adapter throws
 * @param {string} resetAt the ISO time when the rate limit resets
 */
export function markRateLimited(err, resetAt) {
  if (!err || typeof err !== "object" || err.timedOut) {
    return;
  }
  if (typeof resetAt !== "string" || resetAt === "") {
    return;
  }
  err.quotaExhausted = true;
  err.quotaResetAt = resetAt;
}

/**
 * Marks a failed turn whose CLI refused a model, so a parent can replace the model without reading
 * the error text. A turn that timed out, was canceled, or ended on a signal fails for another
 * reason, so it is never marked. The value must be a model id.
 * @param {unknown} err the error `exec` threw
 * @param {unknown} model the model id the CLI refused
 */
export function markModelRefusal(err, model) {
  if (failedForAnotherReason(err) || !isModelId(model)) {
    return;
  }
  err.refusedModel = model;
}

/**
 * Marks a failed turn as a provider safety refusal, so a parent asks about a reworded prompt instead
 * of resending the same one. The mark is never `transient`, because a retry of the same prompt is
 * likely to be refused again. A turn that timed out, was canceled, or ended on a signal fails for
 * another reason, so it is never marked. The caller names the terminal event that decides.
 * @param {unknown} err the error `exec` threw
 */
export function markProviderSafetyRefusal(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.refusal = "provider-safety";
}

/**
 * Marks a failed turn whose CLI reported a context-limit failure. A turn that timed out, was
 * canceled, or ended on a signal fails for another reason, so it is never marked. The caller names
 * the terminal event that decides.
 * @param {unknown} err the error `exec` threw
 */
export function markContextLimit(err) {
  if (failedForAnotherReason(err)) {
    return;
  }
  err.errorKind = "context-limit";
}

/**
 * Stores the prompt-byte sum for the session that the next call resumes. A missing session id
 * stores zero. A replacement stores the bytes that already ran in the new session (ADR 0255).
 * @param {object} state role state to update
 * @param {number | null} [replacementBytes]
 */
export function settleSessionPromptBytes(state, replacementBytes = null) {
  if (replacementBytes !== null) {
    state.sessionPromptBytes = replacementBytes;
    return;
  }
  if (!state.sessionId) {
    state.sessionPromptBytes = 0;
  }
}

/**
 * Clears the session of a role state so the next turn starts a new session. The prompt byte sum
 * restarts at zero for the new session (ADR 0255).
 * @param {object} state role state to update
 */
export function clearRoleSession(state) {
  state.sessionId = null;
  delete state.sessionUnconfirmed;
  delete state.conversationReplaced;
  delete state.pendingFullRules;
  delete state.bodyEditRulesPending;
  delete state.taskSentTo;
  delete state.compactedInstructionsPending;
  settleSessionPromptBytes(state, 0);
}

export function byteLength(text) {
  return Buffer.byteLength(text ?? "");
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value !== "";
}

/**
 * Returns `value` when it is a non-empty string, else `undefined`. A CLI id of any other type,
 * such as a number or an object, is not a session id, so a success path must not store it.
 */
export function asSessionId(value) {
  return isNonEmptyString(value) ? value : undefined;
}

/**
 * Returns the one session id that every `values` entry names, or undefined. A missing or malformed
 * entry, an empty list, or two different ids proves no single session.
 * @param {unknown[]} values raw session id values
 */
export function singleSessionId(values) {
  const ids = new Set(values.map((value) => asSessionId(value) ?? null));
  if (ids.size !== 1) return undefined;
  return [...ids][0] || undefined;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PATH_START =
  "(?:file:(?=\\S)|~[\\\\/]|[A-Za-z]:[\\\\/]|\\\\\\\\|(?<!\\b(?:https?|wss?):)\\/+(?=[^\\s/]))";
// A root that holds white space or a quote.
const SPACED_ROOT = /[\s"'`]/;
const QUOTED_PATH = new RegExp("([\"'`])" + PATH_START + "(?:(?!\\1).)*\\1", "gi");
const BARE_PATH = new RegExp("(?<![\\w/\\\\.~-])" + PATH_START + "[^\\s\"'`]*", "gi");
// The forms in order: an OSC sequence, such as a hyperlink, and a CSI sequence, such as a color.
// Then a charset or one-character escape, and a control character that is not white space.
// The Node.js strip function keeps an OSC link target that holds a space on Node.js 24.
const TERMINAL_SEQUENCE =
  // oxlint-disable-next-line no-control-regex -- Matches terminal escape sequences and control characters.
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d\n]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b(?:[()*+#%][0-~]|[0-?])|[^\P{Cc}\t\n\v\f\r]/gu;
// A token value rest that follows its marker. A redaction before this cleanup can stop at an escaped
// sequence and leave that rest.
const TOKEN_REST = /(?<=token=\[redacted:token\])[^&#\s"'\\,;()[\]{}<>`]+/g;
// The text that a boundary must stay in front of: a path or the host of a download token.
const AFTER_BOUNDARY = new RegExp(`${PATH_START}|raw\\.githubusercontent\\.com`, "iy");
// The text of each mark, in the order that decides between marks with one start: token value, path,
// token rest.
const MARKS = ["[redacted:token]", "[path]", ""];
const [TOKEN_MARK, PATH_MARK, REST_MARK] = MARKS.keys();

/**
 * Removes terminal sequences and control characters. `removed` lists each removal as
 * `[start, end, 0]`. `spaces` lists each offset of `bare` that needs a boundary space. There, a
 * removed text is the only boundary in front of a path, a token host, or an offset of `starts`.
 * @param {string} text
 * @param {Set<number>} starts path mark starts in `text`
 */
function stripTerminalSequences(text, starts) {
  const removed = [];
  const spaces = [];
  let gone = 0;
  const bare = text.replace(TERMINAL_SEQUENCE, (sequence, offset) => {
    const end = offset + sequence.length;
    AFTER_BOUNDARY.lastIndex = end;
    if (!/[\w/\\.~-]$/.test(sequence) && (starts.has(end) || AFTER_BOUNDARY.test(text))) {
      spaces.push(offset - gone);
    }
    removed.push([offset, end, 0]);
    gone += sequence.length;
    return "";
  });
  return { bare, removed, spaces };
}

/**
 * Returns a function that moves an offset across `edits`, the sorted disjoint `[start, end, length]`
 * replacements of one text. An offset inside a replacement moves to its start. A start moves past an
 * insertion at its offset, and an end does not.
 */
function offsetMover(edits) {
  let delta = 0;
  const deltas = edits.map(([from, to, length]) => {
    const before = delta;
    delta += length - (to - from);
    return before;
  });
  return (at, isEnd) => {
    let low = 0;
    let high = edits.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const [from, to] = edits[mid];
      if (from < at || (!isEnd && from === at && to === at)) low = mid + 1;
      else high = mid;
    }
    if (low === 0) return at;
    const [from, to, length] = edits[low - 1];
    const before = deltas[low - 1];
    return at >= to ? at + before + length - (to - from) : from + before;
  };
}

/** Moves `[start, end, mark]` ranges across `edits` and drops each range that becomes empty. */
function moveRanges(ranges, edits) {
  const move = offsetMover(edits);
  return ranges
    .map(([start, end, mark]) => [move(start, false), move(end, true), mark])
    .filter(([start, end]) => start < end);
}

/**
 * Fills each range of `text` with `]`, so a path behind a range starts at a boundary, as behind a
 * marker. Offsets do not change.
 */
function fillRanges(text, ranges) {
  let out = "";
  let at = 0;
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    out += text.slice(at, from) + "]".repeat(end - from);
    at = end;
  }
  return out + text.slice(at);
}

/** Replaces each `[start, end, mark]` range with its mark text. Overlapping ranges get one mark. */
function writeMarks(text, ranges) {
  let out = "";
  let at = 0;
  for (const [start, end, mark] of ranges.sort((a, b) => a[0] - b[0] || a[2] - b[2])) {
    if (start >= at) out += text.slice(at, start) + MARKS[mark];
    at = Math.max(at, end);
  }
  return out + text.slice(at);
}

/**
 * Matches one root anywhere, with either separator and any letter case, up to the next space or
 * quote. A drive also matches its Git Bash form, such as `/c` for `C:`.
 */
function rootPattern(root) {
  const parts = root.split(/[\\/]+/).map(escapeRegExp);
  const drive = /^([A-Za-z]):$/.exec(parts[0]);
  if (drive) parts[0] = `(?:${parts[0]}|[\\\\/]${drive[1]})`;
  return new RegExp(parts.join("[\\\\/]{1,2}") + "(?![\\w-])[^\\s\"'`]*", "gi");
}

/** The path marks of the roots and the path patterns. A quoted path keeps its quotes. */
function pathRanges(text, roots) {
  const ranges = [];
  let unquoted = text;
  for (const root of roots) {
    const pattern = rootPattern(root);
    for (let match; (match = pattern.exec(text)); pattern.lastIndex = match.index + 1) {
      ranges.push([match.index, match.index + match[0].length]);
    }
    unquoted = unquoted.replace(rootPattern(root), (found) => found.replace(/["'`]/g, "_"));
  }
  // The second text lets a quoted path run past a quote inside a root.
  for (const source of new Set([text, unquoted])) {
    for (const match of source.matchAll(QUOTED_PATH)) {
      ranges.push([match.index + 1, match.index + match[0].length - 1]);
    }
    for (const match of source.matchAll(BARE_PATH)) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return ranges.map(([start, end]) => [start, end, PATH_MARK]);
}

// known-limit: relative words after the first space of an unquoted path stay, even under a known root, because nothing marks the path end.
// known-limit: a path that only a terminal sequence separates from a word can stay.
/**
 * Redacts secrets, removes terminal sequences and control characters, redacts secrets again, and
 * masks paths and download tokens. A mark covers a match of the raw text, of the text without the
 * sequences, or of that text with its boundary spaces.
 * @param {string} text terminal error text
 * @param {string[]} roots local roots. A root with a space or a quote is also masked as literal text.
 * @param {{ tokens?: boolean }} [options] `tokens` also redacts download tokens
 */
export function cleanTerminalText(text, roots, { tokens = false } = {}) {
  const spaced = roots
    .map((root) => root.replace(/[\\/]+$/, ""))
    .filter((root) => SPACED_ROOT.test(root));
  const base = redactEnvSecrets(text);
  // Text with no sequence needs one pass.
  if (base.search(TERMINAL_SEQUENCE) < 0) {
    const plain = tokens ? redactEnvSecrets(redactTokenUrls(base)) : base;
    return writeMarks(plain, pathRanges(plain, spaced));
  }
  const marks = (view) => {
    const values = tokens
      ? Array.from(tokenUrlValues(view), (value) => [...value, TOKEN_MARK])
      : [];
    const rests = Array.from(view.matchAll(TOKEN_REST), (rest) => [
      rest.index,
      rest.index + rest[0].length,
      REST_MARK,
    ]);
    return [...values, ...rests, ...pathRanges(fillRanges(view, values), spaced)];
  };
  const raw = marks(base);
  const starts = new Set(raw.filter((mark) => mark[2] === PATH_MARK).map(([start]) => start));
  const stripped = stripTerminalSequences(base, starts);
  // Marks of the text before the second redaction. They follow each of its replacements.
  let moved = [...moveRanges(raw, stripped.removed), ...marks(stripped.bare)];
  let spaces = stripped.spaces;
  // A second redaction finds a value that a sequence split.
  const bare = redactEnvSecrets(stripped.bare, process.env, {
    onReplace: (replaced) => {
      moved = moveRanges(moved, replaced);
      const move = offsetMover(replaced);
      spaces = spaces.map((at) => move(at, false));
    },
  });
  const cuts = [0, ...spaces, bare.length];
  const plain = cuts
    .slice(1)
    .map((end, index) => bare.slice(cuts[index], end))
    .join(" ");
  const inserted = spaces.map((at) => [at, at, 1]);
  // A mark can complete a secret value.
  return redactEnvSecrets(writeMarks(plain, [...moveRanges(moved, inserted), ...marks(plain)]));
}

/** Redacts secret-named environment values, then download tokens, in order. */
export function redactDetailText(text) {
  return redactTokenUrls(redactEnvSecrets(text));
}

/**
 * Cleans decoded structured field text, redacts it again with secrets and download tokens, replaces
 * paths, and cuts.
 * @param {string} text decoded structured field text
 * @param {string[]} roots local roots that can hold a space
 */
export function structuredDetail(text, roots) {
  return boundedDetail(cleanTerminalText(text, roots, { tokens: true }), DETAIL_LIMIT);
}

const DETAIL_GAP = " ... ";

/**
 * Builds the stderr detail. Redacts secrets in the complete raw stderr, drops matching lines, then
 * runs the terminal cleanup with download-token redaction and flattens to one line.
 * Long text keeps its start and end with a space, three dots, and a space within `DETAIL_LIMIT` characters.
 * @param {unknown} stderr raw stderr text
 * @param {string[]} roots local roots that can hold a space
 * @param {(line: string) => boolean} [dropLine] true for a line to drop, judged before the cleanup
 */
export function stderrDetail(stderr, roots, dropLine = () => false) {
  const raw = typeof stderr === "string" ? stderr : "";
  // A line is judged before the terminal cleanup, so a removed sequence cannot make it droppable.
  const kept = redactEnvSecrets(raw)
    .split("\n")
    .filter((line) => !dropLine(line));
  const flat = oneLine(cleanTerminalText(kept.join("\n"), roots, { tokens: true }));
  if (flat.length <= DETAIL_LIMIT) {
    return flat;
  }
  const room = DETAIL_LIMIT - DETAIL_GAP.length;
  const head = Math.ceil(room / 2);
  const tail = room - head;
  return `${flat.slice(0, head).toWellFormed()}${DETAIL_GAP}${flat.slice(-tail).toWellFormed()}`;
}

/**
 * Flattens `text` to one line and keeps at most `limit` characters, the ellipsis included, so the
 * result never exceeds the limit. A limit below the ellipsis length keeps a prefix of the ellipsis.
 * Each cut slice is converted with `toWellFormed`, so no lone surrogate remains.
 */
export function boundedDetail(text, limit) {
  const flat = oneLine(text);
  if (flat.length <= limit) {
    return flat;
  }
  if (limit <= 0) {
    return "";
  }
  if (limit < 3) {
    return "...".slice(0, limit);
  }
  return `${flat.slice(0, limit - 3).toWellFormed()}...`;
}

/**
 * Builds the message for a failed turn: the cause that `execFailureCause` names, else the exit
 * code and `detail`. `detail` falls back to `noDetail` when empty, and `note` follows the detail
 * unbounded.
 * @param {object} failure
 * @param {string} failure.agent display name of the adapter, for example `codex`
 * @param {unknown} failure.err the error `exec` threw
 * @param {number | undefined} failure.timeout timeout of the turn
 * @param {string} failure.detail bounded failure detail
 * @param {string} failure.noDetail text for a turn whose detail is empty
 * @param {string} [failure.note] suffix after the detail
 */
export function failureMessage({ agent, err, timeout, detail, noDetail, note = "" }) {
  const cause = execFailureCause(agent, err, timeout);
  if (cause) {
    return cause;
  }
  return `${agent} exited with code ${err?.exitCode}: ${detail || noDetail}${note}`;
}

/**
 * Returns the message of a turn that carries the closing block the parent reads: the last
 * message that holds a closing block attempt, so a late answer to an event after the block does
 * not replace the report of the turn. An attempt counts whether or not it parses,
 * so a later malformed block still wins and reaches the caller as `raw`, and an earlier block
 * never overrides it. Only when no message holds an exact attempt does the last escaped attempt
 * govern, so an earlier exact record is never replaced by a later escaped one. A quoted exact tag
 * inside a fence is no attempt and does not turn an escaped attempt off. When no message holds an
 * attempt, the last message is returned.
 * @param {string[]} messages assistant messages of one turn, in order and non-empty
 */
export function lastClosingMessage(messages) {
  return (
    messages.findLast(hasExactReportRecordAttempt) ??
    messages.findLast(hasReportRecordAttempt) ??
    messages.at(-1)
  );
}

/**
 * The response text of one adapter turn as the report reader sees it. It keeps the leading
 * whitespace of the governing message, so only a tagged opening line exactly at column 0 counts.
 * @param {unknown} text
 * @returns {string}
 */
export function reportText(text) {
  return String(text).trimEnd();
}

export function closingText(messages) {
  return reportText(lastClosingMessage(messages));
}

/**
 * Sets `state.resolvedModel` to the resolution state of a turn that ran, one of three:
 * - a model id: the output named one model, from well-formed, unambiguous evidence (at least one
 *   value, every value a model id, which is a non-empty string with no whitespace or control
 *   character, and all values equal);
 * - `null`, unresolved: the output was unreadable, malformed, or ambiguous (several models, no
 *   model, a value of another type). An earlier model is replaced, because it describes an earlier
 *   turn, and `--continue-from` compares nothing against it;
 * - the field absent, not reported: the adapter never calls this, as for a CLI that reports no model.
 * The record describes the session the role keeps. An adapter sets it for every turn whose child
 * process ran, failed or not, because a turn that ran may have run the session on another model.
 * An adapter reaches this directly or through `recordResolvedModel`, which calls it with the model
 * values of the output, or with `[]` when the output cannot be tied to the kept session. A direct
 * call with `[]` marks the turn unresolved, for example on a failed turn or on a cancel after the
 * child exited. On a failed turn an adapter skips the call when `childRan` is false.
 * @param {object} state role state; mutated
 * @param {unknown[]} reported the model values the turn output named, malformed ones included
 */
export function setResolvedModel(state, reported) {
  const [first] = reported;
  const named = isModelId(first) && reported.every((m) => m === first);
  state.resolvedModel = named ? first : null;
}

/**
 * False only when `exec` reports that the child process never started (POSIX: no exit code and no
 * timeout, cancel, or signal), so the turn ran no model and the resolved-model record stays. Every
 * other failure, including an error of an unknown shape, counts as a turn that ran, so the record
 * is set from what the output shows, or to unresolved, and never keeps a model the session may have left.
 * An internal stdout-handler end counts as a turn that ran, not a spawn failure.
 * @param {unknown} err the error `exec` threw
 */
export function childRan(err) {
  try {
    if (!err || typeof err !== "object" || err.name !== "ExecError") return true;
    return !(
      err.exitCode == null &&
      !err.timedOut &&
      !err.isCanceled &&
      !err.isTerminated &&
      !err.streamEnded
    );
  } catch {
    return true;
  }
}

/**
 * Records the resolution state of a turn that ran, for the session the role keeps after it. The model
 * evidence counts only when the output's session is that session: the retained id, or the new id that a
 * first turn adopts. An output that reports another session than the retained one (the case
 * `resumeMismatchError` catches), or no valid session, cannot be tied to the kept session, which may
 * have run on any model, so the record is unresolved (`null`). Call it before any check that throws,
 * on the success and the failure path alike.
 * @param {object} state role state; mutated
 * @param {unknown[]} reported the model values the output named
 * @param {string | null} requestedId the session id the turn asked the CLI to resume, or null
 * @param {unknown} returnedId the session id the output reports
 */
export function recordResolvedModel(state, reported, requestedId, returnedId) {
  const session = asSessionId(returnedId);
  const keptSession = Boolean(session) && (!requestedId || session === requestedId);
  setResolvedModel(state, keptSession ? reported : []);
}

/**
 * Throws the cancel error (`isCanceled`) when `signal` is aborted, for a turn whose adapter already
 * returned. The state is left as the adapter set it: the id the CLI reported and the
 * `conversationReplaced` mark both stay, so the next turn sends the preamble or instructions that a
 * replaced conversation never received (ADR 0027, decision 5).
 * @param {AbortSignal | undefined} signal
 * @param {string} name the name in the error message
 */
export function throwIfCanceled(signal, name) {
  if (!signal?.aborted) return;
  throw Object.assign(new Error(`${name} was canceled.`), { isCanceled: true });
}
