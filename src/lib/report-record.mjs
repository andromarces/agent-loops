import { isJsonObject } from "./json.mjs";
import { redactEnvSecrets, redactTokenUrls } from "./redact.mjs";
import {
  fencedLines,
  hasQuotedText,
  paragraphCount,
  pointsOutsideBlock,
  readsAsHiddenVerdictLine,
} from "./report.mjs";

// The tagged opening line of the JSON report record (ADR 0190, decision 1). It holds one JSON
// object, and only whitespace follows its closing fence.
const RECORD_TAG = "```agent-loop-report";
// One backslash directly before the tag. `projectReportRecord` reads it (ADR 0304).
const ESCAPED_RECORD_TAG = `\\${RECORD_TAG}`;
const CLOSING_FENCE = /^\s{0,3}`{3,}\s*$/;
const REPORT_KEYS = ["conclusion", "why", "blockers", "checks", "notes", "deferred"];
const OPTIONAL_KEYS = new Set(["checks", "notes", "deferred"]);
const REQUIRED_LABELS = [
  ["conclusion", "Conclusion"],
  ["why", "Why"],
  ["blockers", "Blockers"],
];
const RECORD_LABELS = [
  ...REQUIRED_LABELS,
  ["checks", "Checks"],
  ["notes", "Notes"],
  ["deferred", "Deferred"],
];

// A task value that a correct report can also hold, so it names no copied label.
const NON_SPECIFIC_VALUE = /^(?:none|n\/a)\.?$/i;

// Upper bound, in UTF-16 code units, on one unknown-key name in a diagnostic (issue #2428).
const UNKNOWN_KEY_LIMIT = 64;
// Use `[...]` rather than `...`: `[` is outside the `TOKEN_PARAM` value class, so a cut directly
// after `token=` stays unchanged by the later `redactJsonReplacer`.
const UNKNOWN_KEY_CUT = "[...]";

// The checkbox prefix that the Markdown hidden-Verdict check strips before it reads a Verdict line.
const CHECKBOX_ITEM = /^(?:\s*(?:[-*+]\s+|\d+[.)]\s+)?)\[[ xX]\]\s*/;

/**
 * True when a fence opened before `index` still covers that line. The probe line is never a fence,
 * so `fencedLines` marks it only while an earlier fence is open.
 * @param {string[]} lines
 * @param {number} index
 * @returns {boolean}
 */
function insideOpenFence(lines, index) {
  const probe = fencedLines([...lines.slice(0, index), "\u0000agent-loop-report-probe"]);
  return probe[probe.length - 1] === true;
}

/**
 * The indexes of the tagged opening lines that are outside every other fence.
 * @param {string} response
 * @returns {number[]}
 */
function taggedOpeners(response) {
  const lines = response.split(/\r?\n/);
  const openers = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === RECORD_TAG && !insideOpenFence(lines, i)) {
      openers.push(i);
    }
  }
  return openers;
}

/**
 * The response as the record parser reads it (ADR 0304). An escaped line is exactly one backslash
 * plus the tag at column 0.
 * - With no exact tagged line anywhere, each escaped line becomes the exact tag. Two escaped lines
 *   then give no report through the one-opener rule, and an escaped line inside a longer fence
 *   stays a quote.
 * - With an exact tagged line and an unfenced exact one, the response is unchanged.
 * - With an exact tagged line and no unfenced exact one, each escaped line becomes a plain fence
 *   line, so its closing fence closes it. An exact record after a complete escaped record is read,
 *   and an exact tag quoted inside a longer fence still gives no report.
 * @param {string} response
 * @returns {string}
 */
function projectReportRecord(response) {
  const lines = response.split(/\r?\n/);
  if (!lines.includes(ESCAPED_RECORD_TAG)) {
    return response;
  }
  if (!lines.includes(RECORD_TAG)) {
    return lines.map((line) => (line === ESCAPED_RECORD_TAG ? RECORD_TAG : line)).join("\n");
  }
  if (taggedOpeners(response).length > 0) {
    return response;
  }
  return lines.map((line) => (line === ESCAPED_RECORD_TAG ? "```" : line)).join("\n");
}

/**
 * The first failing acceptance check, "verdict" or "checks", or null when the review is accepted.
 * The validated verdict and report decide, and no response text is parsed again.
 * @param {object | null} report
 * @param {"accept" | "reject" | null} [verdict]
 * @returns {"verdict" | "checks" | null}
 */
export function acceptanceFailure(report, verdict = null) {
  if (verdict !== "accept") {
    return "verdict";
  }
  return typeof report?.checks === "string" && report.checks.trim() !== "" ? null : "checks";
}

/**
 * True when the projected response holds an unfenced tagged opening line, whether or not the record
 * validates. The projection reads an escaped opening line too (ADR 0304).
 * @param {string} response
 * @returns {boolean}
 */
export function hasReportRecordAttempt(response) {
  return taggedOpeners(projectReportRecord(response)).length > 0;
}

/**
 * True when `response` holds an unfenced exact tagged opening line, before the escaped projection.
 * Message selection uses it to keep an exact attempt ahead of an escaped one.
 * @param {string} response
 * @returns {boolean}
 */
export function hasExactReportRecordAttempt(response) {
  return taggedOpeners(response).length > 0;
}

/**
 * The body of one unfenced tagged record. A child can stop at the JSON object, in which case the
 * parser checks the entire remainder of the response, less its trailing whitespace as `trimEnd`
 * defines it, so a trimmed and an untrimmed response read the same. An init task can have
 * instructions after its record, so it still needs a closing fence. The opening line stays at column
 * 0 in either case.
 * @param {string} response
 * @param {{ allowTrailingText?: boolean }} [options]
 * @returns {string | null}
 */
export function extractReportRecord(response, { allowTrailingText = false } = {}) {
  const lines = response.split(/\r?\n/);
  const openers = taggedOpeners(response);
  if (openers.length !== 1) {
    return null;
  }
  const start = openers[0];
  const end = lines.findIndex((line, index) => index > start && CLOSING_FENCE.test(line));
  if (end === -1) {
    return allowTrailingText
      ? null
      : lines
          .slice(start + 1)
          .join("\n")
          .trimEnd();
  }
  if (!allowTrailingText && lines.slice(end + 1).some((line) => line.trim() !== "")) {
    return null;
  }
  return lines.slice(start + 1, end).join("\n");
}

/** The response text before the tagged opening line, or the empty string when there is none. */
function textBeforeReportRecord(response) {
  const lines = response.split(/\r?\n/);
  const openers = taggedOpeners(response);
  return openers.length === 0 ? "" : lines.slice(0, openers[0]).join("\n");
}

/**
 * The record label names whose value points at response text outside the record, in report order.
 * The text before the tagged opening line is the outside text, and a worker keeps the quoted-text or
 * multi-paragraph exception (ADR 0190, decision 9).
 * @param {string} response
 * @param {object | null} report
 * @param {{ exception?: boolean }} [options]
 * @returns {string[]}
 */
export function outsideReportRecordLabels(response, report, options = {}) {
  return outsideReportRecordMatch(response, report, options).labels;
}

/**
 * Returns the outside-block record label names and whether the documented worker exception matched.
 * @param {string} response
 * @param {object | null} report
 * @param {{ exception?: boolean }} [options]
 * @returns {{ labels: string[], exception: boolean }}
 */
export function outsideReportRecordMatch(response, report, { exception = true } = {}) {
  if (!report) {
    return { labels: [], exception: false };
  }
  const labels = RECORD_LABELS.filter(([key]) => pointsOutsideBlock(report[key])).map(
    ([, label]) => label,
  );
  if (labels.length === 0) {
    return { labels: [], exception: false };
  }
  const before = textBeforeReportRecord(projectReportRecord(response));
  if (before.trim() === "") {
    return { labels: [], exception: false };
  }
  if (labels.length > 1 || !exception) {
    return { labels, exception: false };
  }
  if (hasQuotedText(before) || paragraphCount(before) >= 2) {
    return { labels: [], exception: true };
  }
  return { labels, exception: false };
}

/**
 * The report values of an init task that holds a tagged record, or null when it holds none. A task
 * may hold instructions after the record, and its verdict text is not a reviewer gate, so only the
 * record object's keys and value shapes are read. The child-response last-text, competing-Verdict,
 * and role-verdict rules do not apply (ADR 0190, decision 9).
 * @param {string} task
 * @returns {{ report: object | null }}
 */
export function parseTaskReportRecord(task) {
  const body = extractReportRecord(task, { allowTrailingText: true });
  if (body === null) {
    return { report: null };
  }
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return { report: null };
  }
  if (!isJsonObject(value)) {
    return { report: null };
  }
  const allowed = new Set([...REPORT_KEYS, "verdict"]);
  if (hasDuplicateJsonKeys(body) || Object.keys(value).some((key) => !allowed.has(key))) {
    return { report: null };
  }
  const report = {};
  for (const [key] of REQUIRED_LABELS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null };
    }
    report[key] = read.value;
  }
  for (const key of OPTIONAL_KEYS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null };
    }
    report[key] = read.value;
  }
  return { report };
}

/** The report values of an init task that ends with a tagged record, or null when it holds none. */
function taskRecordValues(task) {
  return parseTaskReportRecord(task).report;
}

/**
 * The record label names whose value equals the value of the same record label in the init task.
 * Only a tagged record in the init task supplies comparison values; a task without one supplies none.
 * @param {object | null} report
 * @param {string | null | undefined} task
 * @returns {string[]}
 */
export function copiedTaskReportRecordLabels(report, task) {
  if (!report || typeof task !== "string") {
    return [];
  }
  const taskRecord = taskRecordValues(task);
  if (taskRecord === null) {
    return [];
  }
  return RECORD_LABELS.filter(([key]) => {
    const value = report[key];
    if (typeof value !== "string") {
      return false;
    }
    const copied = value.trim();
    if (copied === "" || NON_SPECIFIC_VALUE.test(copied)) {
      return false;
    }
    const taskValue = taskRecord[key];
    return typeof taskValue === "string" && copied === taskValue.trim();
  }).map(([, label]) => label);
}

/**
 * True when the raw JSON text repeats a key inside any object, at any depth. `JSON.parse` keeps the
 * last value, so the conflict is only visible in the source text.
 * @param {string} text
 * @returns {boolean}
 */
export function hasDuplicateJsonKeys(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === '"') {
          break;
        }
      }
      const frame = stack.at(-1);
      if (frame?.type === "object" && frame.expectKey) {
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k])) k++;
        if (text[k] === ":") {
          let key;
          try {
            key = JSON.parse(text.slice(i, j + 1));
          } catch {
            key = text.slice(i, j + 1);
          }
          if (frame.keys.has(key)) {
            return true;
          }
          frame.keys.add(key);
          frame.expectKey = false;
        }
      }
      i = j;
      continue;
    }
    if (char === "{") {
      stack.push({ type: "object", keys: new Set(), expectKey: true });
      continue;
    }
    if (char === "[") {
      stack.push({ type: "array" });
      continue;
    }
    if (char === "}" || char === "]") {
      stack.pop();
      continue;
    }
    if (char === "," && stack.at(-1)?.type === "object") {
      stack.at(-1).expectKey = true;
    }
  }
  return false;
}

/** The string or joined array value of one key, or null when the value cannot supply one. */
function reportValue(value, key) {
  if (value === undefined) {
    return OPTIONAL_KEYS.has(key) ? { value: null } : { refused: true };
  }
  if (value === null) {
    return OPTIONAL_KEYS.has(key) ? { value: null } : { refused: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? { refused: true } : { value: trimmed };
  }
  if (!Array.isArray(value)) {
    return { refused: true };
  }
  if (value.length === 0) {
    if (key === "blockers") {
      return { value: "none" };
    }
    return OPTIONAL_KEYS.has(key) ? { value: null } : { refused: true };
  }
  const parts = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return { refused: true };
    }
    const trimmed = item.trim();
    if (trimmed === "") {
      return { refused: true };
    }
    parts.push(trimmed);
  }
  return { value: parts.join("; ") };
}

/**
 * One unknown key name for the diagnostic. Secret-named environment values and
 * `raw.githubusercontent.com` token URLs are redacted before the cut, the name is bounded to
 * `UNKNOWN_KEY_LIMIT` code units with a cut mark, and the cut splits no surrogate pair. The key
 * value is never read.
 * @param {string} key
 * @returns {string}
 */
function boundedUnknownKey(key) {
  const redacted = redactTokenUrls(redactEnvSecrets(key));
  if (redacted.length <= UNKNOWN_KEY_LIMIT) {
    return redacted;
  }
  let end = UNKNOWN_KEY_LIMIT - UNKNOWN_KEY_CUT.length;
  const code = redacted.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${redacted.slice(0, end)}${UNKNOWN_KEY_CUT}`;
}

/** True when the object carries a value for the required label, with an empty `blockers` array counted. */
function holdsRequired(value, key) {
  const raw = value[key];
  if (key === "blockers" && Array.isArray(raw) && raw.length === 0) {
    return true;
  }
  const read = reportValue(raw, key);
  return !read.refused && typeof read.value === "string" && read.value.trim() !== "";
}

/** The labels a parsed JSON object lacks, in report order. */
function missingLabelsOf(value, reviewer) {
  const missing = REQUIRED_LABELS.filter(([key]) => !holdsRequired(value, key)).map(
    ([, label]) => label,
  );
  if (reviewer && value.verdict !== "accept" && value.verdict !== "reject") {
    missing.push("Verdict");
  }
  return missing;
}

/**
 * The verdict word of one line that the hidden-Verdict check selects, or null when it states no
 * readable verdict. Emphasis and code marks are removed from the whole line, the first `Verdict`
 * word starts the value, and the value must hold exactly one word that starts with `accept` or
 * `reject`. After leading separators, that exact word is the first word, followed by end of line,
 * whitespace, or the listed punctuation. A question mark directly after it makes the line
 * unreadable (ADR 0190, decision 4).
 * @param {string} line
 * @returns {"accept" | "reject" | null}
 */
function verdictFromSelectedLine(line) {
  const checkbox = line.match(CHECKBOX_ITEM);
  const text = (checkbox ? line.slice(checkbox[0].length) : line)
    .normalize("NFKC")
    .replace(/[*_`]/g, "");
  const label = text.match(/verdict/i);
  if (!label) {
    return null;
  }
  const value = text.slice(label.index + label[0].length);
  const words = value.match(/[\p{L}][\p{L}\p{N}_-]*/gu) ?? [];
  const verdictWords = words.filter((word) => /^(accept|reject)/i.test(word));
  if (verdictWords.length !== 1) {
    return null;
  }
  const only = verdictWords[0];
  if (!/^(accept|reject)$/i.test(only)) {
    return null;
  }
  const rest = value.replace(/^[\s:—–-]+/u, "");
  const first = rest.match(/^([\p{L}][\p{L}\p{N}_-]*)/u);
  if (!first || first[1].toLowerCase() !== only.toLowerCase()) {
    return null;
  }
  const next = rest.charAt(first[1].length);
  if (next === "?" || (next !== "" && !/[\s.,;:!)\u2014\u2013-]/.test(next))) {
    return null;
  }
  return only.toLowerCase();
}

/**
 * True when every unfenced Verdict line outside the record states the record's own verdict. A line
 * that states another verdict or no readable verdict refuses the record (ADR 0190, decision 4).
 * @param {string} response
 * @param {"accept" | "reject"} verdict
 * @returns {boolean}
 */
function competingVerdictsAgree(response, verdict) {
  const lines = response.split(/\r?\n/);
  const fenced = fencedLines(lines);
  return lines.every((line, index) => {
    if (fenced[index] || !readsAsHiddenVerdictLine(line)) {
      return true;
    }
    return verdictFromSelectedLine(line) === verdict;
  });
}

/**
 * The report record of one child response. A missing record, two tagged opening lines, text after
 * the closing fence, invalid JSON, a duplicated key, an unknown key, a value of another type, or a
 * schema refusal yields a null report (ADR 0190 decisions 2 and 3). A reviewer record also supplies
 * its verdict, and a competing Verdict line in the response must agree with it (decision 4).
 * `missingLabels` names each required label that a parsed JSON object lacks, and `unknownKeys`
 * names each key outside the role's allowed set, so the caller can tell the parent what the record
 * needs without response text. A key name is redacted and bounded. `allowTrailingText` is for an
 * init task that holds instructions after its record; a child response keeps the last-text rule.
 * @param {string} response
 * @param {{ reviewer?: boolean, allowTrailingText?: boolean }} [options]
 * @returns {{ report: object | null, verdict: "accept" | "reject" | null, missingLabels: string[], unknownKeys: string[] }}
 */
export function parseReportRecord(response, { reviewer = false, allowTrailingText = false } = {}) {
  const projected = projectReportRecord(response);
  const body = extractReportRecord(projected, { allowTrailingText });
  if (body === null) {
    return { report: null, verdict: null, missingLabels: [], unknownKeys: [] };
  }
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return { report: null, verdict: null, missingLabels: [], unknownKeys: [] };
  }
  if (!isJsonObject(value)) {
    return { report: null, verdict: null, missingLabels: [], unknownKeys: [] };
  }
  const missingLabels = missingLabelsOf(value, reviewer);
  const allowed = new Set([...REPORT_KEYS, ...(reviewer ? ["verdict"] : [])]);
  const unknownKeys = Object.keys(value)
    .filter((key) => !allowed.has(key))
    .map(boundedUnknownKey);
  if (hasDuplicateJsonKeys(body) || unknownKeys.length > 0) {
    return { report: null, verdict: null, missingLabels, unknownKeys };
  }
  const report = {};
  for (const [key] of REQUIRED_LABELS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null, verdict: null, missingLabels, unknownKeys };
    }
    report[key] = read.value;
  }
  for (const key of OPTIONAL_KEYS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null, verdict: null, missingLabels, unknownKeys };
    }
    report[key] = read.value;
  }
  if (!reviewer) {
    return { report, verdict: null, missingLabels, unknownKeys };
  }
  const verdict = value.verdict;
  if (verdict !== "accept" && verdict !== "reject") {
    return { report: null, verdict: null, missingLabels, unknownKeys };
  }
  if (!competingVerdictsAgree(projected, verdict)) {
    return { report: null, verdict: null, missingLabels, unknownKeys };
  }
  return { report, verdict, missingLabels, unknownKeys };
}
