import { redactEnvSecrets } from "../lib/redact.mjs";
import {
  hasEscapedReportRecordAttempt,
  hasReportRecordAttempt,
  parseReportRecord,
} from "../lib/report-record.mjs";
import { isNonEmptyString } from "./shared.mjs";

// A part that opens a report label starts its own line in the error text join. The heading form names the label
// alone on its line, so it opens a report label line too.
const LABEL_LINE = /^(?:Conclusion|Why|Blockers|Checks|Notes|Deferred)(?::|\s*$)/i;
const INTERLEAVED_MESSAGE = "opencode returned report record attempts from interleaved messages.";
const UNIDENTIFIED_MESSAGE = "opencode returned a report record that spans unidentified parts.";

// Upper bound, in UTF-16 code units, on the joined text of a stream error.
const ERROR_TEXT_LIMIT = 4000;

/**
 * Joins the text parts of a turn into one response. The last message that holds a tagged
 * record attempt governs alone; a split record joins across the parts of one message id.
 * @param {{ part?: { text?: string, messageID?: string } }[]} events
 * @returns {string}
 */
export function joinTextParts(events) {
  return joinJsonReportParts(messageGroups(events));
}

/** The text of each assistant message of a turn, at message boundaries, for the audit selection. */
export function separateMessageTexts(events) {
  return messageGroups(events).map((group) => group.parts.join(""));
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
 * a record attempt. An exact attempt governs over an escaped one, and an escaped attempt governs
 * only when no message holds an exact one. Only one message id's parts join, so a fence or a record
 * never crosses a message boundary. A split record joins across the parts of one message id. An unidentified
 * multi-part accept fails, because its parts cannot prove they belong to one message.
 * @param {Array<{ first: number, last: number, parts: string[], unidentified: boolean }>} messages
 * @returns {string}
 */
function joinJsonReportParts(messages) {
  const exact = messages.filter((group) => hasReportRecordAttempt(group.parts.join("")));
  const attempts =
    exact.length > 0
      ? exact
      : messages.filter((group) => hasEscapedReportRecordAttempt(group.parts.join("")));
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

function joinMessages(messages, join = plainJoinPart) {
  return messages.reduce((text, { parts }) => {
    const opening = parts.join("");
    const breaks = text && opening && !text.endsWith("\n");
    return parts.reduce(join, breaks ? `${text}\n` : text);
  }, "");
}

// The plain join for error text: a part opening a report label starts its own line.
function plainJoinPart(text, part) {
  return LABEL_LINE.test(part) && !text.endsWith("\n") ? `${text}\n${part}` : `${text}${part}`;
}
