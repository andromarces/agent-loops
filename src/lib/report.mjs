// Parses the closing block that reportBlock (src/prompts/rules.mjs) requires
// from every child turn, plus the reviewer Verdict line. Both parse only the
// final block. It starts at the last `Conclusion:` line, or at a lone required
// label or `Verdict:` line directly above that line.
// A column-0 line that holds only a report label name, or only `**Label**`, reads as that label.
// Labels or verdicts in earlier prose therefore never produce a verdict.

const REPORT_LABELS = [
  ["conclusion", "Conclusion", false],
  ["why", "Why", false],
  ["blockers", "Blockers", false],
  ["checks", "Checks", true],
  ["notes", "Notes", true],
  ["deferred", "Deferred", true],
];

export const REPORT_LABEL_NAMES = REPORT_LABELS.map(([, label]) => label);

const LABEL_NAMES = REPORT_LABEL_NAMES.join("|");
const LABEL_OR_VERDICT = [...REPORT_LABEL_NAMES, "Verdict"].join("|");

// Compiles each label pattern once, so a parse never compiles one per call.
const LABEL_PATTERN_BY_KEY = new Map(
  [...REPORT_LABEL_NAMES, "Verdict"].map((label) => [
    label.toLowerCase(),
    new RegExp(`^${label}:\\s*(.*)$`, "i"),
  ]),
);

// A column-0 label line whose name and colon sit inside `**...**`, for example `**Why:** text`.
// Only the six report labels gain this form, so a bold lead with another name stays text.
const BOLD_LABEL = `\\*\\*(?:${LABEL_NAMES}):\\*\\*`;
export const BOLD_LABEL_LINE = new RegExp(`^\\*\\*(${LABEL_NAMES}):\\*\\*(.*)$`, "i");

// A column-0 line that holds only a label name, for example `Conclusion`, or only `**Label**`, for
// example `**Conclusion**`, with optional trailing whitespace. Only the six report labels gain
// these forms. The first capture group holds the plain name, the second the bold name.
const PLAIN_HEADING_LABEL_LINE = new RegExp(
  `^(?:(${LABEL_NAMES})\\s*$|\\*\\*(${LABEL_NAMES})\\*\\*\\s*$)`,
  "i",
);

// The line that starts a plain heading block: a `Conclusion:` line, or a line that holds only
// `Conclusion` or only `**Conclusion**`.
const CONCLUSION_START_LINE = /^(?:Conclusion(?::|\s*$)|\*\*Conclusion\*\*\s*$)/i;

// A line that opens a known report label or a plain `Verdict` line at column 0, in any colon form.
// A lone label name, plain or bold, is no known label line.
const KNOWN_LABEL_LINE = new RegExp(`^(?:(?:${LABEL_NAMES}|Verdict):|${BOLD_LABEL})`, "i");

// A line that opens a plain report label at column 0.
export const PLAIN_LABEL_LINE = new RegExp(`^(?:${LABEL_NAMES}):`, "i");

/**
 * True when `line` opens a known report label or a plain `Verdict` line at column 0, plain or bold.
 * A line inside a fenced code block is no known label.
 * @param {string} line
 * @param {boolean} [fenced]
 * @returns {boolean}
 */
export function isKnownLabelLine(line, fenced = false) {
  return !fenced && KNOWN_LABEL_LINE.test(line);
}

/**
 * Lines inside a fenced code block, from a ``` or ~~~ opener to its matching closer. A bold report
 * label inside a fence stays text. A caller outside this module that reads whole lines uses it, so
 * a fenced line stays text there too.
 * @param {string[]} lines
 * @returns {boolean[]}
 */
export function fencedLines(lines) {
  const fenced = Array.from({ length: lines.length }, () => false);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence !== null) {
      fenced[i] = true;
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length) {
        fence = null;
      }
    } else if (match) {
      fenced[i] = true;
      fence = match[1];
    }
  }
  return fenced;
}

/**
 * Returns the lines of `text` with each column-0 bold report label line normalized to its colon
 * form, for example `**Label:**` to `Label:`. A bold label inside a fenced code block stays text.
 * With `boldLabels` false, the bold lines are unchanged. A lone label name, plain or bold, is left
 * as written, because the plain heading path reads it. A column-0 line that holds only a report
 * label name reads as that label from the last `Conclusion:` line or lone `Conclusion` line to the
 * end, so an earlier lone label name stays prose. A bold heading at that start takes the lines
 * under it as the plain form does, because the plain heading path reads both forms. The fenced
 * flags come with the lines, so a caller never scans the fences twice. With
 * `legacyBoldHeadings`, a line that holds only `**Label**` becomes `Label:` before the plain
 * heading path, as an init task was parsed before the heading forms were unified.
 * @param {string} text
 * @param {boolean} [boldLabels]
 * @param {boolean} [legacyBoldHeadings]
 * @returns {{ lines: string[], fenced: boolean[] }}
 */
function normalizedReportLines(text, boldLabels = true, legacyBoldHeadings = false) {
  const lines = boldLabels ? text.split(/\r?\n/) : text.split("\n");
  const fenced = fencedLines(lines);
  const normalized = !boldLabels
    ? lines
    : lines.map((line, index) => {
        const heading = legacyBoldHeadings ? boldHeadingName(line) : null;
        if (heading !== null) {
          return fenced[index] ? `x${line}` : `${heading}:`;
        }
        if (!BOLD_LABEL_LINE.test(line)) {
          return line;
        }
        return isKnownLabelLine(line, fenced[index])
          ? line.replace(BOLD_LABEL_LINE, "$1:$2")
          : `x${line}`;
      });
  const start = conclusionStart(normalized, fenced);
  return { lines: plainHeadingLines(normalized, fenced, start), fenced };
}

/**
 * The index of the last `Conclusion:` line or line that holds only `Conclusion` or only
 * `**Conclusion**`, outside a fence, or the line count when the response holds none. The plain
 * heading form reads from there, so a lone label name in earlier prose stays prose.
 * @param {string[]} lines
 * @param {boolean[]} fenced
 * @returns {number}
 */
function conclusionStart(lines, fenced) {
  let start = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && CONCLUSION_START_LINE.test(lines[i])) {
      start = i;
    }
  }
  return start;
}

/**
 * Returns the lines from `start` with each column-0 line that holds only a report label name, or
 * only `**Label**`, read as that label, with the non-blank lines under it as its value, joined with
 * a space (issues #1989 and #2020).
 * A line inside a fenced code block stays text. The value stops at a blank line, a list, a Markdown
 * table row, or a label line in any form, so a lone label name with no line under it supplies no
 * value. A line that merely contains a pipe stays part of the value. The line count is kept, so a
 * caller that slices a prefix of the response still measures it.
 * @param {string[]} lines
 * @param {boolean[]} fenced
 * @param {number} start
 * @returns {string[]}
 */
function plainHeadingLines(lines, fenced, start) {
  const out = lines.slice();
  for (let i = start; i < out.length; i++) {
    const name = fenced[i] ? null : reportHeadingName(out[i]);
    if (name === null) {
      continue;
    }
    let end = i + 1;
    const value = [];
    while (end < out.length && !fenced[end] && isHeadingValueLine(out[end], out[end + 1])) {
      value.push(out[end].trim());
      out[end++] = "";
    }
    const label = `${name}:`;
    out[i] = value.length > 0 ? `${label} ${value.join(" ")}` : label;
    i = end - 1;
  }
  return out;
}

/**
 * True when the line under a plain heading label is part of its value: a non-blank line that is
 * neither a list, nor a Markdown table row, nor a label line in any form. A table row stays in the
 * block, so a table under the heading keeps the block unparseable. A line that merely contains a
 * pipe, such as a shell pipeline, is no table row and stays part of the value.
 * @param {string} line
 * @param {string} [next] the line directly below `line`
 * @returns {boolean}
 */
function isHeadingValueLine(line, next) {
  return (
    line.trim() !== "" &&
    !isTableRow(line, next) &&
    !isListLine(line) &&
    !PLAIN_HEADING_LABEL_LINE.test(line) &&
    !readsAsLabelLine(line)
  );
}

/**
 * True when the line belongs to a Markdown table: a delimiter row, or a row directly above one. A
 * line with no pipe is no table row.
 * @param {string} line
 * @param {string} [next] the line directly below `line`
 * @returns {boolean}
 */
function isTableRow(line, next) {
  return (
    isTableDelimiter(line) || (line.includes("|") && next !== undefined && isTableDelimiter(next))
  );
}

// A report label that indentation or markdown decoration hides from the strict
// match, for example `**Deferred**: x`, `*Deferred:* x`, `### Deferred: x`,
// `> Deferred: x`, or `  Deferred: x`. Such a value would otherwise be dropped,
// so the whole block is unparseable and `raw` carries the text.
// The Verdict label is excluded: a malformed verdict already maps to `unknown`
// and never carries report text.
const DECORATED_LABEL_LINE = new RegExp(
  `^(?!(?:${LABEL_NAMES}):)\\s*(?:>\\s*|#{1,6}\\s+|[-*+]\\s*|\\d+[.)]\\s+)*[*_\`]{0,2}(?:${LABEL_NAMES})[*_\`]{0,2}\\s*:`,
  "i",
);

// A dash item or sub-item whose text opens with a bold mark, for example `- **Checks:** ran`, or a
// plain report label name and a colon, for example `- Checks: ran`. When it folds into a label's
// list run, the lead is item text (issues #1006 and #2013). Outside a run, the dropped-list guard
// blanks the block.
const LABEL_DASH_ITEM = new RegExp(`^\\s*- (?:\\*\\*|(?:${LABEL_NAMES}):)`, "i");

// A list line the parser would drop, for example `- item`, `* item`, `1. item`,
// or the same without the space after the marker (`-item`). A run of markers
// alone (`---`), a decimal (`1.5x`), an arrow (`->`), and an ordered marker that
// another list marker follows (`1.-x`, `1.*x`) are not lists: after a bullet
// marker a `>` is rejected, and after an ordered marker a digit or a list marker
// is rejected, so an ordinary sentence that opens this way does not blank the
// block.
const LIST_LINE = /^\s*(?:[-*+](?:\s+\S|[^\s\-*+>])|\d+[.)](?:\s+\S|[^\s\d\-*+]))/;

// A markdown thematic break, for example `* * *` or `- - -`. It matches the
// list pattern but carries no item, so it does not drop text.
const THEMATIC_BREAK = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;

const TABLE_DELIMITER = /^:?-+:?$/;

/**
 * True when the line is a Markdown table delimiter row: cells of only dashes with optional colons,
 * separated by `|`, with or without outer pipes. A line with no `|` is no delimiter row.
 */
function isTableDelimiter(line) {
  if (!line.includes("|")) {
    return false;
  }
  const cells = line.trim().split("|");
  if (cells[0].trim() === "") {
    cells.shift();
  }
  if (cells.at(-1)?.trim() === "") {
    cells.pop();
  }
  return cells.length > 0 && cells.every((cell) => TABLE_DELIMITER.test(cell.trim()));
}

/** True when the block holds a table pair: a line with a `|` and a delimiter row directly below it. */
function hasTablePair(lines) {
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i].includes("|") && isTableDelimiter(lines[i + 1])) {
      return true;
    }
  }
  return false;
}

// An emphasis run at line start needs a letter before the closing `*`. Right after the close, no
// word character or `*` follows, and no letter or ASCII digit is glued after that character. A
// leading `*` is also a spaceless bullet marker.
const EMPHASIS_LINE = /^\s*\*(?=\S)[^*]*(?<=\p{L})\*(?![\w*])(?![^\s]*[\p{L}\d])/u;

// A report label name or `Verdict`, in any case, anywhere in the text, followed by optional
// emphasis or code marks and whitespace and then a colon. It has no lead-in condition on purpose:
// every lead-in rule missed another list shape, so the rule is the widest
// one. It holds every label the strict match, DECORATED_LABEL_LINE, or LIST_LINE reads, and it
// also holds a mid-sentence mention such as `the conclusion: none`. That mention fails closed.
const LABEL_MENTION = new RegExp(`(?:${LABEL_OR_VERDICT})[*_\`]{0,2}\\s*:`, "i");

// A label or `Verdict` mention that bars a prose line from introducing a folded list.
// It differs from LABEL_MENTION in one way: any run of emphasis or code marks may follow the name,
// not at most two. A mark before the name needs no rule, because the match has no lead-in condition.
const HEADING_LABEL_MENTION = new RegExp(`(?:${LABEL_OR_VERDICT})[*_\`]*\\s*:`, "i");

/**
 * True when the response holds a closing block attempt: any report label name or `Verdict`
 * followed by a colon, anywhere in the text, or a `Conclusion:` line or line that holds only
 * `Conclusion` or only `**Conclusion**` outside a fence, which starts a plain heading block. The
 * block need not parse. A
 * response without one is plain prose, such as a late answer to an event after the closing block,
 * or fenced output that quotes a label line on its own.
 * @param {string} response
 * @returns {boolean}
 */
export function hasClosingBlockAttempt(response) {
  if (LABEL_MENTION.test(response)) {
    return true;
  }
  const lines = response.split(/\r?\n/);
  const fenced = fencedLines(lines);
  return lines.some((line, index) => !fenced[index] && CONCLUSION_START_LINE.test(line));
}

/**
 * The closing block runs from the last `Conclusion:` line to the end of the response, and is null
 * without that line. A lone required label line or a lone `Verdict:` line above it, with only blank
 * lines between, joins the block. That label must appear once in the
 * response outside a fence, so a quoted or repeated label stays out. The whole response is
 * normalized first, so a bold label starts a block as its plain form does. With `unlabeled`, a
 * response without a `Conclusion:` label takes the non-blank line directly before the first known
 * report label outside a fence as `Conclusion`. When a bold-lead narration paragraph sits there,
 * the nearest plain prose line above becomes `Conclusion`.
 * @param {string} response
 * @param {{ unlabeled?: boolean, boldLabels?: boolean, legacyBoldHeadings?: boolean, diagnose?: boolean, blankFenced?: boolean, includeFencedStart?: boolean }} [options]
 * @returns {string[] | null}
 */
function closingBlock(
  response,
  {
    unlabeled = false,
    boldLabels = true,
    legacyBoldHeadings = false,
    diagnose = false,
    blankFenced = true,
    includeFencedStart = false,
  } = {},
) {
  // A bold label inside a fenced code block stays text.
  const { lines, fenced } = normalizedReportLines(response, boldLabels, legacyBoldHeadings);
  // By default a `Conclusion:` line inside a fence starts no block, and a fenced line supplies no
  // label when `blankFenced` holds. The guard scan makes fenced lines eligible when
  // `includeFencedStart` holds, and it selects the last eligible `Conclusion:` line as the anchor.
  // `leadingRequiredLabelStart` then extends the block upward over a lone required label or
  // `Verdict:` line.
  const blockFrom = (first) =>
    blankFenced ? withoutFencedLines(lines, first, fenced) : lines.slice(first);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((includeFencedStart || !fenced[i]) && /^Conclusion:\s*/i.test(lines[i])) {
      start = i;
    }
  }
  if (start !== -1) {
    return blockFrom(leadingRequiredLabelStart(lines, start, fenced));
  }
  if (!unlabeled) {
    return null;
  }
  const first = lines.findIndex(
    (line, index) => (includeFencedStart || !fenced[index]) && PLAIN_LABEL_LINE.test(line),
  );
  if (first === -1) {
    return null;
  }
  let before = first - 1;
  while (before >= 0 && lines[before].trim() === "") {
    before--;
  }
  if (before < 0 || !isPlainProseLine(lines[before])) {
    const prose = boldNarrationProseLine(lines, before);
    if (prose === -1) {
      // Diagnosis starts at the first known label when no prose line precedes it, so Why still
      // names missing labels.
      return diagnose ? blockFrom(first) : null;
    }
    before = prose;
  }
  const block = blockFrom(before);
  block[0] = `Conclusion: ${proseText(lines[before])}`;
  return block;
}

/**
 * The block lines from `first`, with each fenced line blanked. A fenced line is quoted text, so it
 * never supplies a report label or a list. The blank keeps the line count that
 * `textBeforeBlock` uses.
 * @param {string[]} lines
 * @param {number} first
 * @param {boolean[]} fenced
 * @returns {string[]}
 */
function withoutFencedLines(lines, first, fenced) {
  return lines.slice(first).map((line, index) => (fenced[first + index] ? "" : line));
}

// The required labels a child can write in their own paragraph above `Conclusion:`, for example
// `Blockers:`. The reviewer `Verdict:` line joins that set.
const LEADING_LABEL_LINES = [
  ...REPORT_LABELS.filter(([, , optional]) => !optional).map(([, label]) => [
    label,
    new RegExp(`^${label}:`, "i"),
  ]),
  ["Verdict", /^Verdict:/i],
];

/**
 * The index where the closing block starts: `start`, or the first lone required label or `Verdict:`
 * line above it. Only blank lines lie between that line and the block.
 * A label line inside a fence stays out. A label that another unfenced line repeats stays out too.
 * So a quoted label neither starts nor extends the block. `fenced` reuses the flags of an earlier
 * scan, so a caller that normalized the lines never scans the fences twice.
 * @param {string[]} lines
 * @param {number} start
 * @param {boolean[]} [fenced]
 * @returns {number}
 */
export function leadingRequiredLabelStart(lines, start, fenced = fencedLines(lines)) {
  let first = start;
  for (;;) {
    let at = first - 1;
    while (at >= 0 && lines[at].trim() === "") {
      at--;
    }
    if (at < 0 || fenced[at]) {
      return first;
    }
    const entry = LEADING_LABEL_LINES.find(([, pattern]) => pattern.test(lines[at]));
    if (!entry) {
      return first;
    }
    const [, pattern] = entry;
    const occurrences = lines.filter((line, index) => !fenced[index] && pattern.test(line));
    if (occurrences.length !== 1) {
      return first;
    }
    first = at;
  }
}

// A column-0 line that opens a bold mark, for example `**Blocker.** The test failed`.
const BOLD_LEAD_LINE = /^\*\*/;

/**
 * The index of the plain prose line above a run of bold-lead narration paragraphs and blank lines,
 * or -1 when there is none. A child can write the conclusion as prose, then bold-lead paragraphs,
 * then the report labels with no `Conclusion:` line.
 * @param {string[]} lines
 * @param {number} from the non-blank line directly above the first known label
 * @returns {number}
 */
function boldNarrationProseLine(lines, from) {
  let at = from;
  while (at >= 0) {
    if (lines[at].trim() === "") {
      at--;
      continue;
    }
    if (isPlainProseLine(lines[at])) {
      return at;
    }
    if (BOLD_LEAD_LINE.test(lines[at])) {
      at--;
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * The closing block with the parser's list folding applied, plus the value each report label reads
 * there. It is null when no closing block attempt exists. `parseReportBlock` and the missing-label
 * diagnosis share this step. A label is present exactly when the parser's label scan reads a value
 * for it.
 * @param {string} response
 * @param {{ boldLabels?: boolean, legacyBoldHeadings?: boolean, diagnose?: boolean }} [options]
 * @returns {{ block: string[], lines: string[] | null, labels: Array<{ key: string, label: string, optional: boolean, value: string | null }>, masked: Map<string, string> } | null}
 */
function foldedReportBlock(
  response,
  { boldLabels = true, legacyBoldHeadings = false, diagnose = false } = {},
) {
  const block = closingBlock(response, {
    unlabeled: true,
    boldLabels,
    legacyBoldHeadings,
    diagnose,
  });
  if (!block) {
    return null;
  }
  const folded = foldEmptyLabelLists(block);
  const lines = folded?.lines ?? null;
  const labels = REPORT_LABELS.map(([key, label, optional]) => {
    const value = lastLabeled(lines ?? block, label)?.value ?? "";
    return { key, label, optional, value: value === "" ? null : value };
  });
  return { block, lines, labels, masked: folded?.masked ?? new Map() };
}

/**
 * The closing block of `response` as report values, or null when the block does not parse.
 * @param {string} response
 * @param {{ boldLabels?: boolean }} [options]
 * @returns {{ report: object } | null}
 */
function reportDetail(response, { boldLabels = true } = {}) {
  const shared = foldedReportBlock(response, { boldLabels });
  if (!shared) {
    return null;
  }
  const { block, lines, labels } = shared;
  if (block.some((line) => DECORATED_LABEL_LINE.test(line) && !LABEL_DASH_ITEM.test(line))) {
    return null;
  }
  // The fold consumes a table under a folded item or a new section, so the table guard reads the
  // block first. ADR 0167 keeps a block that holds a table pair unparseable. The fold still runs,
  // so the missing-label and copied-task diagnostics keep every other label's value.
  if (hasTablePair(block)) {
    return null;
  }
  if (
    !lines ||
    lines.some((line) => DECORATED_LABEL_LINE.test(line)) ||
    hasDroppedList(lines) ||
    hasTablePair(lines)
  ) {
    return null;
  }
  const report = {};
  for (const { key, optional, value } of labels) {
    if (!value) {
      if (optional) {
        report[key] = null;
        continue;
      }
      return null;
    }
    report[key] = value;
  }
  return { report };
}

// A task-list checkbox item, for example `- [x] `. The Verdict check stops on the `x` letter, so
// the hidden-Verdict check reads the text after the checkbox.
const CHECKBOX_ITEM = /^(?:\s*(?:[-*+]\s+|\d+[.)]\s+)?)\[[ xX]\]\s*/;

/**
 * The response lines with their own terminators. A removed line removes its terminator too, and
 * every other byte stays, so a CRLF or mixed-ending report keeps every terminator the parser sees.
 * @param {string} text
 * @returns {{ content: string, terminator: string }[]}
 */
function splitLinesWithTerminators(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\n") continue;
    const crlf = i > start && text[i - 1] === "\r";
    lines.push({
      content: text.slice(start, crlf ? i - 1 : i),
      terminator: crlf ? "\r\n" : "\n",
    });
    start = i + 1;
  }
  lines.push({ content: text.slice(start), terminator: "" });
  return lines;
}

/**
 * True when the item line at `at` belongs to a list that starts directly under a label line, or
 * after one blank line. The walk skips the item's sub-items, continuations, and the blanks already
 * removed in this pass to the column-0 item that starts the list. A list under a bare heading, a
 * prose lead, or a section is no label list.
 * @param {string[]} lines
 * @param {number} at
 * @param {number} blockStart
 * @param {Set<number>} removed the blank line indexes removed so far in this pass
 * @returns {boolean}
 */
function listStartsUnderLabel(lines, at, blockStart, removed) {
  let first = at;
  while (first >= blockStart) {
    if (removed.has(first)) {
      first--;
      continue;
    }
    if (!isListLine(lines[first]) && !isContinuationLine(lines[first])) break;
    first--;
  }
  let listStart = first + 1;
  while (listStart <= at && removed.has(listStart)) listStart++;
  if (listStart > at || !isFoldableItem(lines[listStart], FOLDABLE_ITEM)) return false;
  let above = listStart - 1;
  while (above >= blockStart && removed.has(above)) above--;
  if (above >= blockStart && lines[above].trim() === "") above--;
  if (above < blockStart) return false;
  return PLAIN_LABEL_LINE.test(lines[above]) || BOLD_LABEL_LINE.test(lines[above]);
}

/**
 * The response with every named blank line left out in one pass. A named blank line is one blank or
 * whitespace-only line inside the closing block, after its start and before its final `Verdict:`
 * line or end, directly between a list item, sub-item, or continuation of a list that starts under
 * a label line and an indented continuation line that `isContinuationLine` accepts (issue #2078).
 * A later blank may cross an earlier removed one to reach the list start. Every other line, and
 * every other terminator, stays. An unchanged text returns the original.
 * @param {string} response
 * @returns {string}
 */
function withoutNamedBlankLines(response) {
  const parts = splitLinesWithTerminators(response);
  const contents = parts.map((part) => part.content);
  const block = closingBlock(response, { unlabeled: true, diagnose: true });
  if (!block) return response;
  const start = contents.length - block.length;
  const last = block.findLastIndex((line) => line.trim() !== "");
  const finalVerdictAt =
    last >= 0 && /^Verdict:/i.test(block[last]) ? start + last : contents.length;
  const removed = new Set();
  for (let i = start + 1; i < finalVerdictAt; i++) {
    if (contents[i].trim() !== "") continue;
    if (!isContinuationLine(contents[i + 1] ?? "")) continue;
    if (!listStartsUnderLabel(contents, i - 1, start, removed)) continue;
    removed.add(i);
  }
  if (removed.size === 0) return response;
  return parts.map((part, i) => (removed.has(i) ? "" : part.content + part.terminator)).join("");
}

/** True when the line reads as a Verdict line, a task-list checkbox included. */
export function readsAsHiddenVerdictLine(line) {
  const checkbox = line.match(CHECKBOX_ITEM);
  return readsAsVerdictLine(checkbox ? line.slice(checkbox[0].length) : line);
}

/**
 * True when `response` holds a line that reads as a Verdict line other than the closing block's
 * own final column-0 `Verdict:` label line. The blank-line retry must not hide such a line, because
 * a hidden rejection would then disappear behind the block's final accept verdict. A `Verdict:`
 * line before a later line, such as `Checks:`, is not the block's final line and counts.
 * @param {string} response
 * @returns {boolean}
 */
function hasHiddenVerdictLine(response) {
  const block = closingBlock(response, { unlabeled: true });
  const lines = response.split(/\r?\n/);
  const last = block ? block.findLastIndex((line) => line.trim() !== "") : -1;
  const ownAt =
    last >= 0 && /^Verdict:/i.test(block[last]) ? lines.length - block.length + last : -1;
  return lines.some((line, index) => index !== ownAt && readsAsHiddenVerdictLine(line));
}

/**
 * The report of `response` and whether the blank-line retry produced it. The first parse runs
 * first unchanged, so every input the first parse accepts keeps its report. Only a null first
 * parse retries on the same lines with each named blank line left out, and only when no hidden
 * Verdict line exists. A null result keeps the first-parse setting, so every diagnostic reads the
 * first parse's line array.
 * @param {string} response
 * @param {{ boldLabels?: boolean }} [options]
 * @returns {{ report: object | null, retried: boolean }}
 */
function chosenReport(response, { boldLabels = true } = {}) {
  const main = reportDetail(response, { boldLabels });
  if (main) {
    return { report: main.report, retried: false };
  }
  const retriedResponse = withoutNamedBlankLines(response);
  if (retriedResponse === response || hasHiddenVerdictLine(response)) {
    return { report: null, retried: false };
  }
  const retried = reportDetail(retriedResponse, { boldLabels });
  return retried ? { report: retried.report, retried: true } : { report: null, retried: false };
}

/**
 * The report of `response` under the first parse alone, without the null-only blank-line retry. The
 * OpenCode join calls this on the trimmed plain join and keeps that join when the result is non-null;
 * otherwise it returns the heading-split join, and the retry then runs on the selected text (ADR
 * 0184, decision 4).
 * @param {string} response
 * @param {{ boldLabels?: boolean }} [options]
 * @returns {ReturnType<typeof parseReportBlock>}
 */
export function parseReportBlockFirstParse(response, { boldLabels = true } = {}) {
  return reportDetail(response, { boldLabels })?.report ?? null;
}

/**
 * Extracts the closing block as `{ conclusion, why, blockers, checks, notes, deferred }`, or null when
 * the block does not parse. Each label is matched case-insensitively at line start inside the block
 * only, and the last occurrence wins. `conclusion`, `why`, and `blockers` are required, while an
 * absent or empty optional label maps to null. A `- ` or `N. ` list under a label or after one
 * blank line joins the value with "; ", except a blank-line ordered Verdict line. Every nesting level
 * folds a `- ` or `N. ` sub-item at its parent text column with ", ". Any other list line, table
 * pair, or hidden or decorated label is unparseable, except a dash list under plain prose or a
 * whole-line bold heading.
 * The first parse runs first, and a non-null report returns unchanged. Only a null first parse
 * retries on the same lines with each named blank line left out: one blank or whitespace-only line
 * directly between a list item or sub-item line, or its existing continuation line, and an
 * indented continuation line. The retry runs only when no line other than the block's own final
 * column-0 `Verdict:` label line reads as a Verdict line. Otherwise the first-parse null returns.
 * @param {string} response
 * @param {{ boldLabels?: boolean }} [options]
 * @returns {{ conclusion: string, why: string, blockers: string, checks: string | null, notes: string | null, deferred: string | null } | null}
 */
export function parseReportBlock(response, { boldLabels = true } = {}) {
  return chosenReport(response, { boldLabels }).report;
}

// A pointer to earlier response text, anchored to a short pattern list. A noun phrase counts only
// when `above` ends it, so a comparison such as `above target`, `above the limit`, or `above 80 %`
// stays out. The detection is a heuristic: a pointer that the list misses stays undetected.
const ABOVE_NOUN_POINTER =
  /\b(?:the|this|that|these|those)\s+(?:[\p{L}\p{N}`*_-]+\s+){0,4}above(?=\s*(?:$|[.,;:!?)}\]—–]))/iu;
const ABOVE_VERB_POINTER =
  /\b(?:see|as|stated|described|shown|explained|listed|noted|given|written)\s+(?:it\s+)?above\b/iu;
const CLOSING_BLOCK_POINTER = /\b(?:above|before|earlier in)\s+(?:the\s+)?closing\s+block\b/iu;

// A value that names a report label or `Verdict` points inside the same block.
const NAMED_LABEL_POINTER = new RegExp(`\\b(?:${LABEL_OR_VERDICT})\\b`, "i");

const BLOCKQUOTE_LINE = /^\s{0,3}>/;
const FENCE_LINE = /^\s{0,3}(?:`{3,}|~{3,})/;

/** True when `value` points at response text outside the closing block. */
export function pointsOutsideBlock(value) {
  if (typeof value !== "string" || NAMED_LABEL_POINTER.test(value)) {
    return false;
  }
  return [ABOVE_NOUN_POINTER, ABOVE_VERB_POINTER, CLOSING_BLOCK_POINTER].some((pattern) =>
    pattern.test(value),
  );
}

/** True when `text` holds a quoted passage: a blockquote line or a fenced code block. */
export function hasQuotedText(text) {
  return text.split(/\r?\n/).some((line) => BLOCKQUOTE_LINE.test(line) || FENCE_LINE.test(line));
}

/** The number of non-empty paragraphs in `text`, separated by blank lines. */
export function paragraphCount(text) {
  return text.split(/\r?\n[ \t]*\r?\n/).filter((part) => part.trim() !== "").length;
}

/** The response text before the closing block, or the empty string when there is none. */
function textBeforeBlock(response, block = closingBlock(response, { unlabeled: true })) {
  if (!block) {
    return "";
  }
  const { lines } = normalizedReportLines(response);
  return lines.slice(0, lines.length - block.length).join("\n");
}

/**
 * The report label names whose value points at response text outside the closing block, in report
 * order, for example `["Why"]`. The detection is a heuristic over a small pattern list: a noun
 * phrase whose `above` ends it, a verb before `above`, or a closing-block reference. A word after
 * `above` reads as a comparison and stays out, and a value that names a report label stays inside
 * the block. The check reads one text per label: the folded value with each item's own lead left
 * out, built as diagnostic text for this check. Its separators and lead markup can differ from the
 * folded value, so it is no copy of the value. A label name that starts a dash item is item text
 * rather than a reference, at any nesting depth, while a name inside prose or another item's text
 * stays a reference and keeps the whole value internal.
 * The exception returns no label when `exception` is true and exactly one label points outside the
 * block, with quoted text or two paragraphs before it. Quoted text is a blockquote line or a fenced
 * code block. A reviewer turn passes `exception: false`, because its prompt bars every reference to
 * text outside the block.
 * @param {string} response
 * @param {ReturnType<typeof parseReportBlock>} report
 * @param {{ exception?: boolean }} [options]
 * @returns {string[]}
 */
export function outsideBlockReportLabels(response, report, options = {}) {
  return outsideBlockReportMatch(response, report, options).labels;
}

/**
 * Returns the outside-block label names and whether the documented worker exception matched.
 * @param {string} response
 * @param {ReturnType<typeof parseReportBlock>} report
 * @param {{ exception?: boolean }} [options]
 * @returns {{ labels: string[], exception: boolean }}
 */
export function outsideBlockReportMatch(response, report, { exception = true } = {}) {
  if (!report) {
    return { labels: [], exception: false };
  }
  const { retried } = chosenReport(response);
  const text = retried ? withoutNamedBlankLines(response) : response;
  const folded = foldedReportBlock(text);
  const block = folded?.block ?? null;
  const masked = folded?.masked ?? new Map();
  const labels = REPORT_LABELS.filter(([key]) =>
    pointsOutsideBlock(masked.get(key) ?? report[key]),
  ).map(([, label]) => label);
  if (labels.length === 0) {
    return { labels: [], exception: false };
  }
  const before = textBeforeBlock(text, block);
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

// A task value that a correct report can also hold, so it names no copied label.
const NON_SPECIFIC_VALUE = /^(?:none|n\/a)\.?$/i;

/**
 * The report label names whose value equals the value of the same label in the init task, in report
 * order, for example `["Conclusion"]`. The task label values come from the diagnostic fold that
 * `missingRequiredReportLabels` uses, so a partial task block supplies the values it holds. The task
 * text reads a bold heading as a label line, as it did before the heading forms were unified, so a
 * task keeps its values whatever heading form a response uses. A fenced task line supplies no
 * value. A task value of `none` or `n/a` names no label, because a correct report can hold it.
 * The detection is a heuristic: an exact match names the label, and a value under another label
 * stays out. When the report comes from the retry, each task label value is read both with the
 * first parse and with the retry parse, and a copy names the label when the report value equals
 * either. A report from the first parse uses the first-parse task value only, so the check keeps
 * that behavior there.
 * @param {ReturnType<typeof parseReportBlock>} report
 * @param {string | null | undefined} task
 * @param {string} [response] the response whose parse produced `report`; the task uses the same
 * blank-line retry
 * @returns {string[]}
 */
export function copiedTaskReportLabels(report, task, response) {
  if (!report || typeof task !== "string") {
    return [];
  }
  const taskValues = (text) =>
    new Map(
      (
        foldedReportBlock(text, {
          diagnose: true,
          legacyBoldHeadings: true,
        })?.labels ?? []
      ).map(({ key, value }) => [key, value]),
    );
  const { retried } = typeof response === "string" ? chosenReport(response) : { retried: false };
  const mainTaskValues = taskValues(task);
  const retryTaskValues = retried ? taskValues(withoutNamedBlankLines(task)) : null;
  return REPORT_LABELS.filter(([key]) => {
    const value = report[key];
    if (typeof value !== "string") {
      return false;
    }
    const copied = value.trim();
    if (copied === "" || NON_SPECIFIC_VALUE.test(copied)) {
      return false;
    }
    const matches = (values) => {
      const taskValue = values.get(key);
      return typeof taskValue === "string" && copied === taskValue.trim();
    };
    return matches(mainTaskValues) || (retryTaskValues !== null && matches(retryTaskValues));
  }).map(([, label]) => label);
}

/**
 * Every required label that a null report lacks, in report order: `Conclusion`, `Why`, then
 * `Blockers`. The list is empty when every required label is present or no closing block attempt
 * exists. A structural failure never hides a label that is absent.
 * @param {string} response
 * @returns {string[]}
 */
export function missingRequiredReportLabels(response) {
  const { retried } = chosenReport(response);
  const shared = foldedReportBlock(retried ? withoutNamedBlankLines(response) : response, {
    diagnose: true,
  });
  if (!shared) {
    return [];
  }
  return shared.labels
    .filter(({ optional, value }) => !optional && value === null)
    .map(({ label }) => label);
}

/**
 * True when `response` parses only because bold report labels were normalized. The plain check
 * uses the same retried inner parse, so the bold-label guard sits around the retry. `parsed` is the
 * already-read bold form.
 * @param {string} response
 * @param {ReturnType<typeof parseReportBlock>} [parsed]
 * @returns {boolean}
 */
export function parsesOnlyWithBoldLabels(response, parsed = parseReportBlock(response)) {
  return parsed !== null && parseReportBlock(response, { boldLabels: false }) === null;
}

/**
 * The report for one child result. A multi-part unidentified OpenCode report that parses only
 * through bold normalization is null. The first parse passes through, so a multi-part response
 * parses at most twice.
 * @param {string} response
 * @param {boolean} [multiPartUnidentified]
 * @returns {ReturnType<typeof parseReportBlock>}
 */
export function reportForResult(response, multiPartUnidentified = false) {
  const report = parseReportBlock(response);
  if (!multiPartUnidentified || report === null) {
    return report;
  }
  return parsesOnlyWithBoldLabels(response, report) ? null : report;
}

// A repaired value that carries no finding, for a label that the original response left out.
const NO_REPAIRED_FINDING = /^none\.?$/i;

// The label line of the closing block, after bold-label normalization.
const REPORT_LABEL_LINE = new RegExp(`^(${LABEL_NAMES}):\\s*(.*)$`, "i");
const LABEL_KEY_BY_NAME = new Map(REPORT_LABELS.map(([key, label]) => [label.toLowerCase(), key]));

// The list markers that a repair may convert: a dash, star, or plus bullet, or an ordered marker.
const LIST_MARKER_PREFIX = /^\s*(?:[-*+](?:\s+|(?=\S))|\d+[.)](?:\s+|(?=\S)))/;

/** The word and number content of a value, so list markers, separators, and line breaks do not decide a match. */
function reportContentTokens(value) {
  return value.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The text of a list line without its marker, or the line unchanged when it is no list. */
function withoutListMarker(line) {
  return isListLine(line) ? line.replace(LIST_MARKER_PREFIX, "") : line;
}

/**
 * The normalized content of each report label in `response`, from the last occurrence of the label
 * to the next known label. Every line under the label contributes, so a `*` list or a wrapped line
 * that the parser does not fold still counts as content. `named` holds every label that a line names,
 * so a label line with no content stays apart from a label that the response omits. `holds` holds
 * every label with a parsed value or a word in the content scan, so a dash value counts as held and
 * a list the parser drops still counts by its words. `perLabel` is true only when the parser
 * returns per-label values; a failed fold reads the raw block and keeps the inherited comparison.
 * @param {string} response
 * @param {{ retried?: boolean }} [options] `retried` folds the original with the same blank-line
 * retry as the repaired response
 * @returns {{ sections: Map<string, string[]>, named: Set<string>, holds: Set<string>, perLabel: boolean } | null}
 */
function originalLabelTokens(response, { retried = false } = {}) {
  const shared = foldedReportBlock(retried ? withoutNamedBlankLines(response) : response, {
    diagnose: true,
  });
  if (!shared) {
    return null;
  }
  const { block, labels, lines } = shared;
  const sections = new Map();
  const named = new Set();
  let current = null;
  for (const line of block) {
    const match = line.match(REPORT_LABEL_LINE);
    if (match) {
      current = LABEL_KEY_BY_NAME.get(match[1].toLowerCase()) ?? null;
      if (current !== null) {
        sections.set(current, reportContentTokens(match[2]));
        named.add(current);
      }
      continue;
    }
    if (isKnownLabelLine(line)) {
      current = null;
      continue;
    }
    if (current !== null) {
      sections.get(current).push(...reportContentTokens(withoutListMarker(line)));
    }
  }
  // The parsed label value decides a wordless value: a dash, inline or folded from a list, is a
  // value the original holds. The content scan still marks a label whose words the parser drops,
  // such as a star-list finding, so the inherited comparison stays unchanged for that shape.
  const parsedValue = new Map(labels.map(({ key, value }) => [key, value]));
  const holds = new Set(
    REPORT_LABELS.map(([key]) => key).filter(
      (key) => parsedValue.get(key) !== null || (sections.get(key)?.length ?? 0) > 0,
    ),
  );
  return { sections, named, holds, perLabel: lines !== null };
}

/** True when both lists hold the same words in the same order. */
function sameTokens(left, right) {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

// Maintainer triage: keep a parser fix for a regression, a dropped finding, or an incorrect
// acceptance. Leave an unsupported format uncovered until the repair ships, and keep a repeated
// repair failure actionable.

/**
 * True when a repaired report restates only what the original response already held.
 * The repair is untrusted: each label keeps the normalized content of the original, whatever list
 * form it used, and a reviewer verdict must match an explicit original verdict. A label line that
 * the original wrote with no value is empty, not absent, so the repair must leave it empty. A label
 * that the original omits may gain only a `none` finding, whose sole word is `none` in any case. A
 * dash value is a value the original holds, so it keeps the same comparison as any other held
 * value. The empty-label rule applies only when the parser returns per-label values for the
 * original block. When the fold fails and the parser reads the raw block, the inherited comparison
 * alone applies, with no added-value check. A word that the repair adds, drops, or moves between
 * labels leaves the repair unused, so a repair can never create an acceptance that the original
 * response did not state (issue #2015).
 * @param {string} response the original child response
 * @param {string} repairedResponse the repair turn response
 * @param {ReturnType<typeof parseReportBlock>} report the parsed repaired report
 * @param {{ reviewer?: boolean }} [options]
 * @returns {boolean}
 */
export function repairedReportMatches(
  response,
  repairedResponse,
  report,
  { reviewer = false } = {},
) {
  if (!report) {
    return false;
  }
  const original = originalLabelTokens(response, {
    retried: chosenReport(repairedResponse).retried,
  });
  if (original === null) {
    return false;
  }
  const { sections: originals, named, holds, perLabel } = original;
  for (const [key] of REPORT_LABELS) {
    const originalTokens = originals.get(key) ?? [];
    const repaired = reportContentTokens(report[key] ?? "");
    if (perLabel && !holds.has(key)) {
      // The parser returned per-label values, and the original left this label empty or omitted, so
      // any value is an addition, a lone dash included. An empty line stays empty; a label that no
      // line names may gain only a `none` finding, whose sole word is `none` in any case.
      const repairedValue = report[key];
      if (repairedValue === null) {
        continue;
      }
      if (named.has(key)) {
        return false;
      }
      if (!(repaired.length === 1 && NO_REPAIRED_FINDING.test(repaired[0]))) {
        return false;
      }
      continue;
    }
    // The inherited comparison. It applies to every held label, and to every label when the fold
    // failed and the parser read the raw block.
    if (originalTokens.length === 0) {
      if (
        repaired.length > 0 &&
        !(repaired.length === 1 && NO_REPAIRED_FINDING.test(repaired[0]))
      ) {
        return false;
      }
      continue;
    }
    if (!sameTokens(originalTokens, repaired)) {
      return false;
    }
  }
  if (reviewer) {
    const originalVerdict = parseVerdict(response);
    if (originalVerdict !== "accept" && originalVerdict !== "reject") {
      return false;
    }
    const repairedVerdict = parseVerdict(repairedResponse);
    if (repairedVerdict !== originalVerdict) {
      return false;
    }
    // An accept needs the same evidence that the gate reads. A repair cannot supply a label or a
    // Checks line that the original response left out or left empty.
    if (
      repairedVerdict === "accept" &&
      REPORT_LABELS.some(
        ([labelKey, , optional]) => !optional && (originals.get(labelKey)?.length ?? 0) === 0,
      )
    ) {
      return false;
    }
    if (repairedVerdict === "accept" && (originals.get("checks")?.length ?? 0) === 0) {
      return false;
    }
  }
  return true;
}

// The list shapes that fold under a label: a `-` or an ordered `N.` marker at column 0, exactly
// one ASCII space (U+0020), then an item. Any other separator
// (a tab, a nonbreaking space, a second space), a spaceless bullet, an indented bullet, a `*` or
// `+` bullet, and an `N)` item stay lists that hasDroppedList rejects.
const FOLDABLE_ITEM = /^(?:- |\d+\. )(?=\S)/;

// The item shape that folds under a prose heading: a dash item only. An ordered item
// there stays a list that hasDroppedList rejects.
const HEADING_ITEM = /^- (?=\S)/;

// The nesting levels that fold into their parent item.
// A sub-item line holds ASCII spaces up to the parent item text column.
// Then come a `-` or `N. ` marker, one ASCII space, and the item.
// The indent is the parent text column: `- ` takes two spaces, `1. a` three, and `10. a` four.
// Another indent width and a tab stay lists that hasDroppedList rejects.
const foldableSubitem = (marker) => new RegExp(`^ {${marker.length}}(?:- |\\d+\\. )(?=\\S)`);

// An ordered sub-item at the parent text column, with exactly one ASCII space after its marker.
const orderedSubitem = (marker) => new RegExp(`^ {${marker.length}}\\d+\\. (?=\\S)`);

const LABEL_WORD_THEN_SEPARATOR = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:\\p{N}+[^\\p{L}\\p{N}]*)?(?:${LABEL_OR_VERDICT})\\s*[^\\p{L}\\p{N}\\s]`,
  "iu",
);

/**
 * True when the line reads as a report label or `Verdict` line under any markup or separator. After
 * NFKC normalization it skips every leading character that is no letter or digit, such as quote,
 * heading, list, and emphasis marks, in any count. It then skips one optional number. It holds a
 * label name or `Verdict`, any case, optional whitespace, and a character that is no letter, digit,
 * or whitespace. Every colon variant (`:`, `：`, `∶`) and every other separator therefore matches,
 * and the check names no markup or separator shape. A label word that a letter, digit, or
 * whitespace-then-letter follows (`Notes about x`, `Why this matters:`) is prose and does not match.
 */
function readsAsLabelLine(line) {
  return LABEL_WORD_THEN_SEPARATOR.test(line.normalize("NFKC"));
}

const VERDICT_WORD_THEN_SEPARATOR = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:\\p{N}+[^\\p{L}\\p{N}]*)?Verdict\\s*[^\\p{L}\\p{N}\\s]`,
  "iu",
);

/**
 * True when the line reads as a `Verdict` line under any markup or separator. After NFKC
 * normalization it skips leading non-letter, non-digit characters and one optional number. It then
 * holds `Verdict`, any case, optional whitespace, and a character that is no letter, digit, or
 * whitespace. An ordered sub-item never folds it into item text.
 */
function readsAsVerdictLine(line) {
  return VERDICT_WORD_THEN_SEPARATOR.test(line.normalize("NFKC"));
}

/** True when the line is a list item. A thematic break and an emphasis run are not lists. */
function isListLine(line) {
  return LIST_LINE.test(line) && !THEMATIC_BREAK.test(line) && !EMPHASIS_LINE.test(line);
}

/** True when the line is an item that matches `pattern` and may fold into a label's value. */
function isFoldableItem(line, pattern) {
  return pattern.test(line) && isListLine(line);
}

/** True when the line is a `- ` or `N. ` sub-item at the parent text column, unless an ordered item reads as a Verdict line. */
function isFoldableSubitem(line, marker) {
  // An ordered sub-item that reads as a Verdict line never folds, so a rejection stays visible.
  // A dash sub-item folds.
  const hiddenVerdict = orderedSubitem(marker).test(line) && readsAsVerdictLine(line);
  return foldableSubitem(marker).test(line) && isListLine(line) && !hiddenVerdict;
}

/**
 * True when the line is an indented prose line that continues the item above: ASCII
 * spaces or tabs, then text that is neither a list, a thematic break, nor a report label or
 * `Verdict` line. An indented list line or label line is no continuation and keeps its earlier
 * outcome: hasDroppedList refuses the list, and the label line never folds into an item.
 */
function isContinuationLine(line) {
  return (
    /^[ \t]+\S/.test(line) &&
    !isListLine(line) &&
    !THEMATIC_BREAK.test(line) &&
    !readsAsLabelLine(line)
  );
}

// The lead of a dash or ordered item, plain or bold, for example `Checks:` or `**Checks:**`.
const ITEM_LEAD = new RegExp(`^(?:\\*\\*)?(?:${LABEL_NAMES})(?:\\*\\*)?:`, "i");

/**
 * The text of an item with its own report label lead left out, for the diagnostic outside-block
 * text. Its separators and lead markup can differ from the folded value.
 */
function withoutItemLead(text) {
  return text.replace(ITEM_LEAD, "");
}

/**
 * The text of the item at `start` and of its direct sub-items at every deeper level, joined with
 * ", ", and the last line used. `marker` is the full marker prefix of the parent line, so its
 * length is the column where the sub-item marker starts. `masked` is the same text with the lead
 * of each part left out, for the diagnostic outside-block text; its separators and lead markup can
 * differ from the folded value.
 */
function takeSubitems(lines, start, marker) {
  const [subMarker] = lines[start].match(foldableSubitem(marker));
  const text = lines[start].slice(subMarker.length).trim();
  const parts = [text];
  const masked = [withoutItemLead(text)];
  let i = start;
  while (i + 1 < lines.length && isFoldableSubitem(lines[i + 1], subMarker)) {
    const nested = takeSubitems(lines, i + 1, subMarker);
    parts.push(nested.text);
    masked.push(nested.masked);
    i = nested.end;
  }
  return { text: parts.join(", "), masked: masked.join(", "), end: i };
}

/**
 * The last line used by the continuation lines after the item at `from`: the indented lines
 * directly below it. Each line joins the part it continues with a space.
 * @param {string[]} lines
 * @param {number} from
 * @param {string[]} continuation
 * @param {string[]} maskedParts
 * @returns {number}
 */
function takeContinuations(lines, from, continuation, maskedParts) {
  let i = from;
  while (i + 1 < lines.length && isContinuationLine(lines[i + 1])) {
    const next = lines[++i].trim();
    continuation.push(next);
    // A continuation joins the part it continues, with the space the fold uses, so a wrapped
    // sentence reaches one check rather than two (issue #2014 review).
    maskedParts[maskedParts.length - 1] += ` ${next}`;
  }
  return i;
}

/**
 * The items that match `pattern` and directly follow line `start`, and the last line used. Each
 * item absorbs its sub-items at every deeper level, joined with ", ". The continuation lines after
 * them join with a space, like a Markdown lazy continuation.
 */
function takeItems(lines, start, pattern, { refuseOrderedVerdict = false } = {}) {
  let i = start;
  const items = [];
  const masked = [];
  while (i + 1 < lines.length && isFoldableItem(lines[i + 1], pattern)) {
    if (refuseOrderedVerdict && isOrderedVerdictItem(lines[i + 1])) {
      break;
    }
    const [marker] = lines[++i].match(pattern);
    const text = lines[i].slice(marker.length).trim();
    const parts = [text];
    const maskedParts = [withoutItemLead(text)];
    while (i + 1 < lines.length && isFoldableSubitem(lines[i + 1], marker)) {
      const nested = takeSubitems(lines, i + 1, marker);
      parts.push(nested.text);
      maskedParts.push(nested.masked);
      i = nested.end;
    }
    const continuation = [];
    i = takeContinuations(lines, i, continuation, maskedParts);
    items.push([parts.join(", "), ...continuation].join(" "));
    masked.push(maskedParts.join(", "));
  }
  return { items, masked: masked.join("; "), end: i };
}

/** True when the line is a column-0 ordered item that reads as a Verdict line. */
function isOrderedVerdictItem(line) {
  return /^\d+\. /.test(line) && readsAsVerdictLine(line);
}

/** Appends text to a label line's value, joined with "; " when the line already holds a value. */
function appendToLabel(label, text) {
  const hasValue = label.slice(label.indexOf(":") + 1).trim() !== "";
  return `${label}${hasValue ? "; " : " "}${text}`;
}

/**
 * The report label name of a column-0 heading line, plain or bold, or null when the line holds no
 * heading. Only the six report labels gain this form. An adapter that splits or joins response text
 * uses it: when the trimmed plain join (no separator except before a report label) gives a null
 * report, the OpenCode join starts a part on its own line if this recognizes the part's first
 * line, the text so far ends in a non-whitespace character, and a later unfenced line of that
 * part opens a report label, plain or bold.
 * @param {string} line
 * @returns {string | null}
 */
export function reportHeadingName(line) {
  const match = line.match(PLAIN_HEADING_LABEL_LINE);
  return match ? (match[1] ?? match[2]) : null;
}

/** The label name of a column-0 line that holds only `**Label**`, or null for any other line. */
function boldHeadingName(line) {
  return line.match(PLAIN_HEADING_LABEL_LINE)?.[2] ?? null;
}

/**
 * The text that a report line supplies as prose: the label name of a column-0 heading line, plain
 * or bold, so both forms supply the same value, and otherwise the trimmed line.
 */
function proseText(line) {
  return reportHeadingName(line) ?? line.trim();
}

/**
 * A plain prose line that may introduce a folded list: its first character is not
 * whitespace, `*`, `_`, a backtick, `>`, or `#`, is not a list, and names no report label or
 * `Verdict` followed by any run of marks, optional whitespace, and a colon anywhere. A malformed or decorated label, a `Verdict` line, and a
 * `*` line therefore never supply a field value. A column-0 heading line, plain or bold, is the
 * lone label name, so it supplies prose here as the plain form does.
 */
function isPlainProseLine(line) {
  if (reportHeadingName(line) !== null) {
    return true;
  }
  return /^[^\s*_`>#]/.test(line) && !isListLine(line) && !HEADING_LABEL_MENTION.test(line);
}

/**
 * True when the line can start or continue the issue #2069 run: its first character is a Unicode
 * letter or digit, it holds at least one letter, it is a plain prose line, it is no list item, and
 * it ends with no pipe. The start rule excludes `<`, `[`, `|`, `>`, `#`, `=`, `-`, `*`, `_`, a
 * backtick, and a fence by construction. `isPlainProseLine` keeps the leading-backtick rule and
 * rejects a leading space, `*`, `_`, a backtick, `>`, `#`, a list marker, and a label mention.
 * @param {string} line
 * @returns {boolean}
 */
function isProseParagraphLine(line) {
  return (
    /^[\p{L}\p{N}]/u.test(line) &&
    /\p{L}/u.test(line) &&
    isPlainProseLine(line) &&
    !isListLine(line) &&
    !line.trimEnd().endsWith("|")
  );
}

const BOLD_PROSE_LINE = /^\*\*[^*]+\*\*$/;

/**
 * True when the line is a whole-line bold prose heading that can introduce a folded list.
 * Examples are `**Reviewer notes.**`. The bold must wrap the whole line, so a `*` bullet and
 * a `**bold** note` line with trailing text stay out.
 */
function isBoldProseLine(line) {
  return BOLD_PROSE_LINE.test(line) && !isListLine(line) && !HEADING_LABEL_MENTION.test(line);
}

function trimTrailingBlanks(out) {
  while (out.length > 0 && out.at(-1).trim() === "") {
    out.pop();
  }
}

/**
 * The index of the label line that owns the prose run ending at `out[from]`, or -1 when the entries
 * above it are no run of prose sections. A section is one line or a paragraph of consecutive lines
 * that `isProseParagraphLine` accepts, separated from its neighbour by exactly one blank line. Any
 * other line, a label line with no blank above it, and two blank lines all supply no owner.
 * @param {string[]} out
 * @param {number} from
 * @returns {number}
 */
function proseSectionOwner(out, from) {
  let at = from;
  while (at >= 0) {
    if (!isProseParagraphLine(out[at])) {
      return -1;
    }
    // Move up to the first line of this paragraph.
    while (at > 0 && out[at - 1].trim() !== "" && !PLAIN_LABEL_LINE.test(out[at - 1])) {
      if (!isProseParagraphLine(out[at - 1])) {
        return -1;
      }
      at--;
    }
    if (at < 2 || out[at - 1].trim() !== "" || out[at - 2].trim() === "") {
      return -1;
    }
    if (PLAIN_LABEL_LINE.test(out[at - 2])) {
      return at - 2;
    }
    at -= 2;
  }
  return -1;
}

/**
 * The prose paragraph that starts at `lines[start]`: its consecutive non-blank lines that can
 * start or continue the issue #2069 run, joined with a space, and the last line used. A line that a
 * dash list directly follows is a lead section, not part of this paragraph.
 * @param {string[]} lines
 * @param {number} start
 * @returns {{ text: string, end: number }}
 */
function proseParagraph(lines, start) {
  const parts = [proseText(lines[start])];
  let end = start;
  while (end + 1 < lines.length) {
    const next = lines[end + 1];
    if (next.trim() === "" || !isProseParagraphLine(next)) {
      break;
    }
    if (
      isFoldableItem(lines[end + 2] ?? "", HEADING_ITEM) ||
      (lines[end + 2]?.trim() === "" && isFoldableItem(lines[end + 3] ?? "", HEADING_ITEM))
    ) {
      break;
    }
    parts.push(proseText(next));
    end++;
  }
  return { text: parts.join(" "), end };
}

/**
 * The prose sections in `out` from `from`, in order. A section is a group of consecutive non-blank
 * entries, and its lines join with a space.
 * @param {string[]} out
 * @param {number} from
 * @returns {string[]}
 */
function proseSections(out, from) {
  const sections = [];
  let section = [];
  for (let i = from; i < out.length; i++) {
    if (out[i].trim() === "") {
      if (section.length > 0) {
        sections.push(section.join(" "));
        section = [];
      }
      continue;
    }
    section.push(out[i].trim());
  }
  if (section.length > 0) {
    sections.push(section.join(" "));
  }
  return sections;
}

/**
 * Folds each section under a report label line into that label's value. A section is a bare dash
 * run, or a prose lead with its `- ` run, and exactly one blank line comes before each. A prose lead
 * follows the prose-lead rules, the whole-line bold heading included. A run under one label folds
 * when a plain prose paragraph with no list is followed by a plain prose lead with its dash list:
 * the paragraph joins as `; <prose>`, and its lines join with a space. A paragraph followed by a bare
 * dash list and no prose lead starts no such run, and so does a two-line paragraph after the lead
 * followed by a separate bare dash list. Markers drop, and sections join each other and an existing
 * value with a semicolon and a space.
 * Each item absorbs the `- ` or `N. ` sub-items right after it, joined with ", ".
 * Null when the guards below reject a label in `sectioned` or a folded label appears again. A table
 * pair is no concern of this fold, because the caller refuses it before it reads this result.
 * `masked` holds, per label, one text for the outside-block check: the folded value with each
 * item's own lead left out, built as diagnostic text. Its separators and lead markup can differ
 * from the folded value, so it is no copy of the value. A continuation line stays in the item text
 * it continues.
 * @param {string[]} lines
 * @returns {{ lines: string[], masked: Map<string, string> } | null}
 */
function foldEmptyLabelLists(lines) {
  const out = [];
  const folded = [];
  // Labels that took a section fold, labels past the general rule, and labels that broke it.
  // `sectioned` gains a label from the `extra` dash loop, the bare-dash branch, or
  // `foldedAfterBlank`. `proseRun` holds the labels that took the issue #2069 run fold, so only
  // that run folds a following prose section with no list.
  const sectioned = new Set();
  const proseRun = new Set();
  const nonCanonical = new Set();
  const invalid = new Set();
  // The outside-block text of each label: the folded value with each item's own lead left out,
  // built as diagnostic text. Its separators and lead markup can differ from the folded value, so
  // it is no copy of the value. A later occurrence of a label replaces the earlier one.
  const masked = new Map();
  const labelKey = (labelText) =>
    LABEL_KEY_BY_NAME.get(labelText.slice(0, labelText.indexOf(":")).trim().toLowerCase()) ?? null;
  const appendMasked = (text, addition) => `${text}${text.trim() === "" ? " " : "; "}${addition}`;
  const addMasked = (labelText, addition) => {
    const key = labelKey(labelText);
    if (key !== null) {
      masked.set(key, appendMasked(masked.get(key) ?? "", addition));
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (PLAIN_LABEL_LINE.test(line)) {
      const inlineKey = labelKey(line);
      if (inlineKey !== null) {
        masked.set(inlineKey, line.slice(line.indexOf(":") + 1).trim());
      }
      let { items, masked: itemMasked, end } = takeItems(lines, i, FOLDABLE_ITEM);
      if (items.length === 0 && lines[i + 1]?.trim() === "") {
        // One blank line then a dash or ordered run under the same label folds too.
        // Two blank lines and every other list shape stay for hasDroppedList.
        // A blank-line ordered item that reads as a Verdict line stays unparseable.
        ({
          items,
          masked: itemMasked,
          end,
        } = takeItems(lines, i + 1, FOLDABLE_ITEM, {
          refuseOrderedVerdict: true,
        }));
      }
      let extra = false;
      // Any number of bare dash sections, each after exactly one blank line (issue #2005).
      while (items.length > 0 && lines[end + 1]?.trim() === "") {
        const next = takeItems(lines, end + 1, HEADING_ITEM);
        if (next.items.length === 0) {
          break;
        }
        items.push(...next.items);
        itemMasked = appendMasked(itemMasked, next.masked);
        end = next.end;
        extra = true;
      }
      if (items.length > 0) {
        const label = line.trim();
        folded.push({ label: label.slice(0, label.indexOf(":")), index: out.length });
        if (extra) {
          sectioned.add(out.length);
        }
        addMasked(label, itemMasked);
        out.push(appendToLabel(label, items.join("; ")));
        i = end;
        continue;
      }
    } else if (
      (isPlainProseLine(line) || isBoldProseLine(line)) &&
      out.length > 0 &&
      out.at(-1).trim() === ""
    ) {
      const at = out.findLastIndex((entry) => entry.trim() !== "");
      const oneBlankBefore = i >= 2 && lines[i - 1]?.trim() === "" && lines[i - 2]?.trim() !== "";
      let { items, masked: itemMasked, end } = takeItems(lines, i, HEADING_ITEM);
      let foldedAfterBlank = false;
      if (
        items.length === 0 &&
        isPlainProseLine(line) &&
        oneBlankBefore &&
        lines[i + 1]?.trim() === "" &&
        !nonCanonical.has(at)
      ) {
        // Exactly one blank line before the prose and one before its dash list folds (issue #2005).
        // The fold consumes both blanks, so a later section needs its own blank line.
        ({ items, masked: itemMasked, end } = takeItems(lines, i + 1, HEADING_ITEM));
        foldedAfterBlank = items.length > 0;
      }
      // A prose section above this line, with no list, folds together with it into the label that
      // owns the run (issue #2069). A label line directly above the run keeps the earlier path.
      const owner = at >= 0 && PLAIN_LABEL_LINE.test(out[at]) ? at : proseSectionOwner(out, at);
      if (
        items.length > 0 &&
        owner >= 0 &&
        (owner === at || (oneBlankBefore && isProseParagraphLine(line)))
      ) {
        const lead = `${proseText(line).replace(/:$/, "")}: `;
        // Adds the label to `invalid` when it is `sectioned` and `oneBlankBefore` is false.
        if (sectioned.has(owner) && !oneBlankBefore) {
          invalid.add(owner);
        }
        if (!oneBlankBefore) {
          nonCanonical.add(owner);
        }
        folded.push({ label: out[owner].slice(0, out[owner].indexOf(":")), index: owner });
        if (owner === at) {
          addMasked(out[owner], `${lead}${itemMasked}`);
          out[owner] = appendToLabel(out[owner], `${lead}${items.join("; ")}`);
        } else {
          // The prose paragraphs above join in order, each with no list as `; <prose>`, and this
          // leading section last. The fold consumes the raw prose lines, so no text is dropped.
          const prose = proseSections(out, owner + 1);
          addMasked(out[owner], [...prose, `${lead}${itemMasked}`].join("; "));
          out[owner] = appendToLabel(
            out[owner],
            [...prose, `${lead}${items.join("; ")}`].join("; "),
          );
          sectioned.add(owner);
          proseRun.add(owner);
          out.length = owner + 1;
        }
        if (foldedAfterBlank) {
          sectioned.add(owner);
          trimTrailingBlanks(out);
        }
        i = end;
        continue;
      }
      if (
        items.length === 0 &&
        at >= 0 &&
        owner === at &&
        proseRun.has(at) &&
        oneBlankBefore &&
        isProseParagraphLine(line) &&
        !nonCanonical.has(at)
      ) {
        // A prose section with no list that follows the lead in the same run joins the value, its
        // paragraph lines joined with a space (issue #2069).
        const section = proseParagraph(lines, i);
        folded.push({ label: out[at].slice(0, out[at].indexOf(":")), index: at });
        addMasked(out[at], section.text);
        out[at] = appendToLabel(out[at], section.text);
        trimTrailingBlanks(out);
        i = section.end;
        continue;
      }
    } else if (
      isFoldableItem(line, HEADING_ITEM) &&
      i >= 2 &&
      lines[i - 1]?.trim() === "" &&
      lines[i - 2]?.trim() !== ""
    ) {
      // A bare dash section after a preceding section, with exactly one blank line before it.
      const at = out.findLastIndex((entry) => entry.trim() !== "");
      if (at >= 0 && PLAIN_LABEL_LINE.test(out[at]) && !nonCanonical.has(at)) {
        const { items, masked: itemMasked, end } = takeItems(lines, i - 1, HEADING_ITEM);
        if (items.length > 0) {
          folded.push({ label: out[at].slice(0, out[at].indexOf(":")), index: at });
          sectioned.add(at);
          addMasked(out[at], itemMasked);
          out[at] = appendToLabel(out[at], items.join("; "));
          trimTrailingBlanks(out);
          i = end;
          continue;
        }
      }
    }
    out.push(line);
  }
  // A sectioned label holds only its value line, blanks, and later label lines.
  // The scan stops at the `isKnownLabelLine` break, the non-blank line that adds the label to
  // `invalid`, or the end of `out`.
  // Null when the scan adds a label in `sectioned` to `invalid`.
  for (const at of sectioned) {
    for (let j = at + 1; j < out.length; j++) {
      if (isKnownLabelLine(out[j])) {
        break;
      }
      if (out[j].trim() !== "") {
        invalid.add(at);
        break;
      }
    }
  }
  // Null when `invalid` is not empty. Every block that parsed at ffaf28d0 keeps its values, except
  // a table pair, which the caller refuses before it reads this result.
  if (invalid.size > 0) {
    return null;
  }
  // Null when a folded label's `lastLabeled` index differs from its fold index.
  return folded.every(({ label, index }) => lastLabeled(out, label).index === index)
    ? { lines: out, masked }
    : null;
}

/**
 * True when the block holds a list line the parser would drop. A label holds
 * one line, so a list anywhere in the block that foldEmptyLabelLists left is
 * dropped, including under an earlier occurrence of a label that a later
 * occurrence shadows and after the reviewer `Verdict:` line.
 * @param {string[]} lines
 * @returns {boolean}
 */
function hasDroppedList(lines) {
  return lines.some(isListLine);
}

/**
 * Extracts the reviewer verdict from a `Verdict:` line inside the closing block. The verdict word
 * alone, or the word closed by an optional sentence period, maps to that word. A punctuation
 * separator, whitespace, and a clause after the word also map to that word. A clause that names
 * either verdict maps to `unknown`, because it does not state one verdict. A verdict outside the
 * block, a missing line, or a malformed line maps to `unknown`, and process success never implies
 * acceptance. A `Verdict:` line inside a fenced code block supplies no verdict.
 * @param {string} response
 * @returns {"accept" | "reject" | "unknown"}
 */
export function parseVerdict(response) {
  return verdictFrom(closingBlock(response));
}

/**
 * Returns the validated JSON verdict or the parsed Markdown verdict line for `reportFormat`.
 * @param {{ response?: string, verdict?: string | null }} result
 * @param {"markdown" | "json"} [reportFormat]
 * @returns {"accept" | "reject" | "unknown" | null}
 */
export function resultVerdictForFormat(result, reportFormat = "markdown") {
  if (reportFormat === "json") {
    return result.verdict ?? null;
  }
  return parseVerdict(result.response);
}

/**
 * The verdict for the OpenCode split-message guard. It makes fenced lines eligible when choosing
 * the last `Conclusion:` line, then extends the block upward over a lone required label or
 * `Verdict:` line, so every stream that a split refused still refuses. It never supplies a report
 * or a gate.
 * @param {string} response
 * @returns {"accept" | "reject" | "unknown"}
 */
export function guardVerdict(response) {
  return verdictFrom(closingBlock(response, { blankFenced: false, includeFencedStart: true }));
}

/** The verdict word of a closing block, or `unknown` when the block holds no clear verdict. */
function verdictFrom(block) {
  const line = block ? (lastLabeled(block, "Verdict")?.value ?? null) : null;
  const value = line ? line.replace(/\.$/, "") : null;
  const match = value ? value.match(/^(accept|reject)(?:\s*[—–:,.-]\s+(.*))?$/i) : null;
  if (!match) {
    return "unknown";
  }
  if (match[2] && /\b(accept|reject)\b/i.test(match[2])) {
    return "unknown";
  }
  return match[1].toLowerCase();
}

/** Last line in `lines` that opens `label`, with its value and index. */
function lastLabeled(lines, label) {
  const pattern = LABEL_PATTERN_BY_KEY.get(label.toLowerCase());
  let found = null;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(pattern);
    if (match) {
      found = { value: match[1].trim(), index: i };
    }
  }
  return found;
}

/**
 * The first failing acceptance check, "verdict" or "checks", or null when the review is accepted.
 * An accept counts only with a Checks line in the closing block. That matches the parent rule the
 * prompt states and the interactive --require-accept gate. An accept without a
 * Checks line is treated as not accepted.
 * The optional stored report is the one the turn result carries, so a fail-closed null is kept.
 * @param {string} response
 * @param {ReturnType<typeof parseReportBlock>} [report]
 * @returns {"verdict" | "checks" | null}
 */
export function acceptanceFailure(response, report = parseReportBlock(response)) {
  if (parseVerdict(response) !== "accept") {
    return "verdict";
  }
  return report?.checks ? null : "checks";
}
