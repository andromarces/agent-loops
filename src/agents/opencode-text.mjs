import { redactEnvSecrets } from "../lib/redact.mjs";
import { hasReportRecordAttempt, parseReportRecord } from "../lib/report-record.mjs";
import {
  BOLD_LABEL_LINE,
  PLAIN_LABEL_LINE,
  REPORT_LABEL_NAMES,
  fencedLines,
  guardVerdict,
  hasClosingBlockAttempt,
  leadingRequiredLabelStart,
  parseReportBlockFirstParse,
  reportHeadingName,
} from "../lib/report.mjs";
import { isNonEmptyString } from "./shared.mjs";

// A part that opens a report label. The reviewer `Verdict:` line is excluded: it gates acceptance,
// so a `Verdict:` that sat mid-line before the join stays mid-line and reads as `unknown` rather
// than becoming a verdict the model never wrote on its own line. The heading form names the label
// alone on its line, so it opens a label line too.
const LABEL_LINE = new RegExp(`^(?:${REPORT_LABEL_NAMES.join("|")})(?::|\\s*$)`, "i");
const BLOCK_LABEL_LINE = new RegExp(
  `^(?:(?:${REPORT_LABEL_NAMES.join("|")})(?::|\\s*$)|Verdict:)`,
  "i",
);
const BLOCK_START = /^Conclusion(?::|\s*$)/i;

const INTERLEAVED_MESSAGE = "opencode returned closing block attempts from interleaved messages.";
const UNIDENTIFIED_MESSAGE = "opencode returned a closing block that spans unidentified parts.";

// Upper bound, in UTF-16 code units, on the joined text of a stream error.
const ERROR_TEXT_LIMIT = 4000;

/**
 * Joins the text parts of a turn into one response. Parts group into messages by `part.messageID`
 * (parts without a valid id form one unidentified message). A part glues to the one before it,
 * except that a part opening a report label line starts its own line, and a new message starts its
 * own line. That join is returned unchanged when its trimmed form gives a report. Otherwise a
 * part whose first line is a lone report heading starts its own line when the text so far ends in
 * a non-whitespace character and a later unfenced line of that part opens a report label, plain
 * or bold. The plain join is selected when its trimmed text gives a first-parse report, and the
 * heading-split join otherwise; the null-only blank-line retry then runs on the selected text, so
 * it never changes which join is chosen (ADR 0184, decision 4).
 * The last message that holds a closing block attempt governs alone: earlier
 * attempt-holding messages drop, messages without an attempt stay. The split guard reads the
 * plain join, so its result never changes.
 * The error text is redacted (ADR 0017) and bounded to its last 4000 code units. A later
 * redaction pass with a different environment can grow it past that bound.
 * In a json run, a message holds an attempt when it holds an unfenced tagged record line, the
 * governing message's parts are joined and validated, and the Markdown guard, bold-heading
 * projection, and plain-join fallback do not run (ADR 0190, decision 7).
 * @throws {Error} when two attempt-holding messages interleave in the stream, or when the
 * governing message is the unidentified one, joins to an accept verdict, and its closing block
 * label lines come from more than one part.
 * @param {{ part?: { text?: string, messageID?: string } }[]} events
 * @param {"markdown" | "json"} [reportFormat]
 * @returns {string}
 */
export function joinTextParts(events, reportFormat = "markdown") {
  const messages = messageGroups(events);
  if (reportFormat === "json") {
    return joinJsonReportParts(messages);
  }

  // Sorted by `first`, two spans overlap exactly when one starts before the previous one ends.
  const attempts = messages.filter((group) => hasClosingBlockAttempt(group.parts.join("")));
  for (let i = 1; i < attempts.length; i += 1) {
    if (attempts[i].first < attempts[i - 1].last) {
      throw boundedError(INTERLEAVED_MESSAGE, messages);
    }
  }
  const governing = attempts.at(-1);
  if (
    governing?.unidentified &&
    guardVerdict(joinMessages([governing], plainJoinPart)) === "accept" &&
    labelLinePartCount(projectBoldHeadings(governing.parts)) > 1
  ) {
    throw boundedError(UNIDENTIFIED_MESSAGE, messages);
  }

  const dropped = new Set(attempts);
  dropped.delete(governing);
  const kept = messages.filter((group) => !dropped.has(group));
  const plainText = joinMessages(kept, plainJoinPart);
  return parseReportBlockFirstParse(plainText.trim()) === null ? joinMessages(kept) : plainText;
}

/** The text parts grouped by message id; parts without a valid id form one unidentified message. */
function messageGroups(events) {
  const groups = new Map();
  events.forEach(({ part }, position) => {
    const key = isNonEmptyString(part.messageID) ? part.messageID : null;
    const group = groups.get(key) ?? { first: position, parts: [] };
    group.last = position;
    group.parts.push(part.text);
    group.unidentified = key === null;
    groups.set(key, group);
  });
  // A Map keeps insertion order, which is the order of each message's first part.
  return [...groups.values()];
}

/**
 * The joined text of the governing json record message, or the last message when no message holds
 * a record attempt. Only one message id's parts join, so a fence or a record never crosses a
 * message boundary. A split record joins across the parts of one message id. An unidentified
 * multi-part accept fails, because its parts cannot prove they belong to one message.
 * @param {Array<{ first: number, last: number, parts: string[], unidentified: boolean }>} messages
 * @returns {string}
 */
function joinJsonReportParts(messages) {
  const attempts = messages.filter((group) => hasReportRecordAttempt(group.parts.join("")));
  for (let i = 1; i < attempts.length; i += 1) {
    if (attempts[i].first < attempts[i - 1].last) {
      throw boundedError(INTERLEAVED_MESSAGE, messages);
    }
  }
  const governing = attempts.at(-1) ?? messages.at(-1);
  if (!governing) {
    return "";
  }
  const text = governing.parts.join("");
  if (governing.unidentified && governing.parts.length > 1) {
    const parsed = parseReportRecord(text, { reviewer: true });
    if (parsed.verdict === "accept") {
      throw boundedError(UNIDENTIFIED_MESSAGE, messages);
    }
  }
  return text;
}

/**
 * Builds a stream error: the cause, then the joined text. The text is redacted first, because a
 * cut inside a secret value leaves a suffix that exact-value redaction no longer matches. A longer
 * text keeps its last ERROR_TEXT_LIMIT code units, cut on a code point boundary, after a line that
 * states the cut.
 */
function boundedError(cause, messages) {
  const text = redactEnvSecrets(joinMessages(messages, plainJoinPart));
  if (text.length <= ERROR_TEXT_LIMIT) return new Error(`${cause}\n${text}`);
  let tail = text.slice(-ERROR_TEXT_LIMIT);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  const note = `[text cut: the last ${tail.length} of ${text.length} characters follow]`;
  return new Error(`${cause}\n${note}\n${tail}`);
}

function joinMessages(messages, join = joinPart) {
  return messages.reduce((text, { parts }) => {
    const opening = parts.join("");
    const breaks = text && opening && !text.endsWith("\n");
    return parts.reduce(join, breaks ? `${text}\n` : text);
  }, "");
}

/**
 * Builds the plain projection of `parts` for the split guard. Each line that holds only
 * `**Label**` outside a fence loses its four marker characters, at the part that carries each one,
 * wherever the split falls. Every other character stays, so a message with no such line projects
 * to itself and the guard reads it as the plain join does.
 * @param {string[]} parts
 * @returns {string[]}
 */
function projectBoldHeadings(parts) {
  const spans = [];
  const text = parts.reduce((joined, part) => {
    const next = plainJoinPart(joined, part);
    spans.push([next.length - part.length, next.length]);
    return next;
  }, "");
  const lines = text.split("\n");
  const fenced = fencedLines(lines);
  const removed = parts.map(() => new Set());
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const start = offset;
    offset += line.length + 1;
    if (fenced[index] || !line.startsWith("**") || reportHeadingName(line) === null) continue;
    const end = line.trimEnd().length;
    for (const at of [start, start + 1, start + end - 2, start + end - 1]) {
      const partIndex = spans.findIndex(([from, to]) => from <= at && at < to);
      if (partIndex !== -1) removed[partIndex].add(at - spans[partIndex][0]);
    }
  }
  return parts.map((part, index) =>
    removed[index].size === 0
      ? part
      : part
          .split("")
          .filter((_, at) => !removed[index].has(at))
          .join(""),
  );
}

/**
 * Counts the parts that a label line of the closing block touches, in the join of `parts`. The
 * block starts at the last `Conclusion:` line, or at a lone required label line or `Verdict:`
 * line above it. A label line touches every part that holds one of its
 * characters, so a label cut across parts counts both. A line terminator or trailing space is no
 * character of the line. Text before the block and plain prose after it touch no label line.
 */
function labelLinePartCount(parts) {
  const spans = [];
  const text = parts.reduce((joined, part) => {
    const next = plainJoinPart(joined, part);
    spans.push([next.length - part.length, next.length]);
    return next;
  }, "");

  let offset = 0;
  const lines = text.split("\n").map((line) => {
    const span = [offset, offset + line.trimEnd().length];
    offset += line.length + 1;
    return { line, span };
  });
  const last = lines.findLastIndex(({ line }) => BLOCK_START.test(line));
  const start =
    last === -1
      ? -1
      : leadingRequiredLabelStart(
          lines.map(({ line }) => line),
          last,
        );
  const touched = new Set();
  for (const { line, span } of lines.slice(Math.max(start, 0))) {
    if (start === -1 || !BLOCK_LABEL_LINE.test(line)) continue;
    spans.forEach(([from, to], index) => {
      if (from < span[1] && span[0] < to) touched.add(index);
    });
  }
  return touched.size;
}

// The plain join, which the split guard reads, so its result never changes.
function plainJoinPart(text, part) {
  return LABEL_LINE.test(part) && !text.endsWith("\n") ? `${text}\n${part}` : `${text}${part}`;
}

// True when a line after the first opens a report label, plain or bold, outside a fence. The fence
// status comes from the text so far plus the part, so an opener in an earlier part counts too.
function hasLaterReportLabelLine(text, part) {
  const partLines = part.split(/\r?\n/);
  const lines = (text + part).split(/\r?\n/);
  const fenced = fencedLines(lines);
  const first = lines.length - partLines.length;
  return partLines
    .slice(1)
    .some(
      (line, index) =>
        !fenced[first + index + 1] && (PLAIN_LABEL_LINE.test(line) || BOLD_LABEL_LINE.test(line)),
    );
}

function joinPart(text, part) {
  const heading =
    /\S$/.test(text) &&
    reportHeadingName(part.split(/\r?\n/, 1)[0]) !== null &&
    hasLaterReportLabelLine(text, part);
  return (LABEL_LINE.test(part) || heading) && !text.endsWith("\n")
    ? `${text}\n${part}`
    : `${text}${part}`;
}
