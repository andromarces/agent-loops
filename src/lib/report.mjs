// Helpers the tagged JSON report record reads from the child response text:
// fence tracking, outside-block pointers, and the hidden-Verdict line check.

const LABEL_OR_VERDICT = "Conclusion|Why|Blockers|Checks|Notes|Deferred|Verdict";

// A pointer to earlier response text, anchored to a short pattern list. A noun phrase counts only
// when `above` ends it, so a comparison such as `above target` stays out.
const ABOVE_NOUN_POINTER =
  /\b(?:the|this|that|these|those)\s+(?:[\p{L}\p{N}`*_-]+\s+){0,4}above(?=\s*(?:$|[.,;:!?)}\]—–]))/iu;
const ABOVE_VERB_POINTER =
  /\b(?:see|as|stated|described|shown|explained|listed|noted|given|written)\s+(?:it\s+)?above\b/iu;
// A coordinated report verb counts only after a determiner and an evidence noun before `is`/`are`, unless a contrast word or currency amount follows.
const ABOVE_QUOTED_POINTER =
  /(?<![\p{L}\p{N}])quoted\s+(?:it\s+)?[*_]*above(?=[*_]*(?:\s*(?:$|[.,;:!?()}\]—–])|\s+-\s|\s+(?:as|for|from|in|verbatim|with)(?![\p{L}\p{N}\p{Pd}])|\s+(?:and|but)\s+(?<=\b(?:the|this|that|these|those)\s+(?:results?|errors?|outputs?|logs?|traces?|messages?|text|failures?|diffs?)\s+(?:is|are)\s+[*_]*quoted\s+(?:it\s+)?[*_]*above\s+(?:and|but)\s)(?!(?:(?!\.(?:\s|$)|[;:!?\r\n]).)*(?:\b(?:below|under|beneath|over|than|within|exceeds|exceed)\b|\p{Sc}\s?\d))(?:applies|apply|shows|show|matches|match|confirms|confirm|explains|explain|reproduces|reproduce|fails|fail)\b))/iu;
// Inline-code and double-quoted spans are mentions; a code span closes with a matching backtick run, and two backticks keep words apart.
const MENTION_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|"[^"]*"|\u201c[^\u201c\u201d]*\u201d/g;
const CLOSING_BLOCK_POINTER = /\b(?:above|before|earlier in)\s+(?:the\s+)?closing\s+block\b/iu;

// A value that names a report label or `Verdict` points inside the same report.
const NAMED_LABEL_POINTER = new RegExp(`\\b(?:${LABEL_OR_VERDICT})\\b`, "i");

const BLOCKQUOTE_LINE = /^\s{0,3}>/;
const FENCE_LINE = /^\s{0,3}(?:`{3,}|~{3,})/;
const CHECKBOX_ITEM = /^(?:\s*(?:[-*+]\s+|\d+[.)]\s+)?)\[[ xX]\]\s*/;
const VERDICT_WORD_THEN_SEPARATOR = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:\\p{N}+[^\\p{L}\\p{N}]*)?Verdict\\s*[^\\p{L}\\p{N}\\s]`,
  "iu",
);

/**
 * Lines inside a fenced code block, from a ``` or ~~~ opener to its matching closer.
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

/** True when `value` points at response text outside the report record. */
export function pointsOutsideBlock(value) {
  if (typeof value !== "string" || NAMED_LABEL_POINTER.test(value)) {
    return false;
  }
  return (
    [ABOVE_NOUN_POINTER, ABOVE_VERB_POINTER, CLOSING_BLOCK_POINTER].some((pattern) =>
      pattern.test(value),
    ) || ABOVE_QUOTED_POINTER.test(value.replace(MENTION_SPAN, "``"))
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

function readsAsVerdictLine(line) {
  return VERDICT_WORD_THEN_SEPARATOR.test(line.normalize("NFKC"));
}

/** True when the line reads as a Verdict line, a task-list checkbox included. */
export function readsAsHiddenVerdictLine(line) {
  const checkbox = line.match(CHECKBOX_ITEM);
  return readsAsVerdictLine(checkbox ? line.slice(checkbox[0].length) : line);
}
