import { isJsonObject } from "./json.mjs";
import {
  acceptanceFailure,
  copiedTaskReportLabels,
  fencedLines,
  hasQuotedText,
  paragraphCount,
  pointsOutsideBlock,
} from "./report.mjs";

// The tagged opening line of the JSON report record (ADR 0190, decision 1). It holds one JSON
// object, and only whitespace follows its closing fence.
const RECORD_TAG = "```agent-loop-report";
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

// The checkbox prefix that the Markdown hidden-Verdict check strips before it reads a Verdict line.
const CHECKBOX_ITEM = /^(?:\s*(?:[-*+]\s+|\d+[.)]\s+)?)\[[ xX]\]\s*/;

// A line that reads as a Verdict line under any markup or separator, as the Markdown hidden-Verdict
// check reads it. The record fence keeps the record's own JSON out of this scan.
const VERDICT_LINE = /^[^\p{L}\p{N}]*(?:\p{N}+[^\p{L}\p{N}]*)?Verdict\s*[^\p{L}\p{N}\s]/iu;
const VERDICT_VALUE = /Verdict\s*[^\p{L}\p{N}\s]\s*(.*)$/iu;
const VERDICT_WORD = /^(accept|reject)(?:\s*[—–:,.-]\s+(.*))?$/i;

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
 * The first failing acceptance check, "verdict" or "checks", or null when the review is accepted.
 * A json run reads the validated verdict and report, and never parses the response with the Markdown
 * parser; a markdown run keeps `acceptanceFailure` (ADR 0190, decision 6).
 * @param {"markdown" | "json"} reportFormat
 * @param {string} response
 * @param {object | null} report
 * @param {"accept" | "reject" | null} [verdict]
 * @returns {"verdict" | "checks" | null}
 */
export function acceptanceFailureForFormat(reportFormat, response, report, verdict = null) {
  if (reportFormat !== "json") {
    return acceptanceFailure(response, report);
  }
  if (verdict !== "accept") {
    return "verdict";
  }
  return typeof report?.checks === "string" && report.checks.trim() !== "" ? null : "checks";
}

/**
 * True when `response` holds an unfenced tagged opening line, whether or not the record validates.
 * @param {string} response
 * @returns {boolean}
 */
export function hasReportRecordAttempt(response) {
  return taggedOpeners(response).length > 0;
}

/**
 * The JSON body of the single tagged record, or null when the response holds no record, more than one
 * unfenced tagged opening line, no closing fence, or text after the closing fence. An init task may
 * hold instructions after its record, so `allowTrailingText` drops only that last-text rule. The
 * opening line stays at column 0 in either case.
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
    return null;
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
export function outsideReportRecordLabels(response, report, { exception = true } = {}) {
  if (!report) {
    return [];
  }
  const labels = RECORD_LABELS.filter(([key]) => pointsOutsideBlock(report[key])).map(
    ([, label]) => label,
  );
  if (labels.length === 0) {
    return [];
  }
  const before = textBeforeReportRecord(response);
  if (before.trim() === "") {
    return [];
  }
  if (labels.length > 1 || !exception) {
    return labels;
  }
  return hasQuotedText(before) || paragraphCount(before) >= 2 ? [] : labels;
}

/** The report values of an init task that ends with a tagged record, or null when it holds none. */
function taskRecordValues(task) {
  return (
    parseReportRecord(task, { reviewer: true, allowTrailingText: true }).report ??
    parseReportRecord(task, { reviewer: false, allowTrailingText: true }).report
  );
}

/**
 * The record label names whose value equals the value of the same record label in the init task.
 * A task that holds a tagged record supplies the values directly, and a task without one keeps the
 * Markdown fold until removal (ADR 0190, decision 9).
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
    return copiedTaskReportLabels(report, task);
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

/** The line text that the hidden-Verdict check reads, with a task-list checkbox removed. */
function verdictLineText(line) {
  const checkbox = line.match(CHECKBOX_ITEM);
  return (checkbox ? line.slice(checkbox[0].length) : line).normalize("NFKC");
}

/** The verdict word of a line that reads as a Verdict line, or null when it states none clearly. */
function verdictWordFromLine(line) {
  const text = verdictLineText(line);
  if (!VERDICT_LINE.test(text)) {
    return null;
  }
  const match = text.match(VERDICT_VALUE);
  if (!match) {
    return null;
  }
  const value = match[1]
    .replace(/^[*_`\s]+/, "")
    .replace(/[*_`\s]+$/, "")
    .replace(/\.$/, "")
    .trim();
  const word = value.match(VERDICT_WORD);
  if (!word || (word[2] && /\b(accept|reject)\b/i.test(word[2]))) {
    return null;
  }
  return word[1].toLowerCase();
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
    if (fenced[index] || !VERDICT_LINE.test(verdictLineText(line))) {
      return true;
    }
    const word = verdictWordFromLine(line);
    return word !== null && word === verdict;
  });
}

/**
 * The report record of one child response. A missing record, two tagged opening lines, text after
 * the closing fence, invalid JSON, a duplicated key, an unknown key, a value of another type, or a
 * schema refusal yields a null report (ADR 0190 decisions 2 and 3). A reviewer record also supplies
 * its verdict, and a competing Verdict line in the response must agree with it (decision 4).
 * `missingLabels` names each required label that a parsed JSON object lacks, so the caller can tell
 * the parent what the record needs without response text. `allowTrailingText` is for an init task
 * that holds instructions after its record; a child response keeps the last-text rule.
 * @param {string} response
 * @param {{ reviewer?: boolean, allowTrailingText?: boolean }} [options]
 * @returns {{ report: object | null, verdict: "accept" | "reject" | null, missingLabels: string[] }}
 */
export function parseReportRecord(response, { reviewer = false, allowTrailingText = false } = {}) {
  const body = extractReportRecord(response, { allowTrailingText });
  if (body === null) {
    return { report: null, verdict: null, missingLabels: [] };
  }
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return { report: null, verdict: null, missingLabels: [] };
  }
  if (!isJsonObject(value)) {
    return { report: null, verdict: null, missingLabels: [] };
  }
  const missingLabels = missingLabelsOf(value, reviewer);
  const allowed = new Set([...REPORT_KEYS, ...(reviewer ? ["verdict"] : [])]);
  if (hasDuplicateJsonKeys(body) || Object.keys(value).some((key) => !allowed.has(key))) {
    return { report: null, verdict: null, missingLabels };
  }
  const report = {};
  for (const [key] of REQUIRED_LABELS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null, verdict: null, missingLabels };
    }
    report[key] = read.value;
  }
  for (const key of OPTIONAL_KEYS) {
    const read = reportValue(value[key], key);
    if (read.refused) {
      return { report: null, verdict: null, missingLabels };
    }
    report[key] = read.value;
  }
  if (!reviewer) {
    return { report, verdict: null, missingLabels };
  }
  const verdict = value.verdict;
  if (verdict !== "accept" && verdict !== "reject") {
    return { report: null, verdict: null, missingLabels };
  }
  if (!competingVerdictsAgree(response, verdict)) {
    return { report: null, verdict: null, missingLabels };
  }
  return { report, verdict, missingLabels };
}
