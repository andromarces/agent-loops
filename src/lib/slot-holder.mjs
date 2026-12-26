// The holder of a test slot as text (ADR 0347): the command that its slot record holds, and the
// line that a waiter reports when it wins no slot.
import { homedir } from "node:os";
import { oneLine } from "./error-message.mjs";
import { redactAndClean, redactEnvSecrets } from "./redact.mjs";

const MAX_COMMAND_CHARS = 200;

// `NAME=` at a token start. A token starts the text, or follows a space, a quote, or a shell
// operator.
const ASSIGNMENT = /(?<=^|[\s"'`;&|(])[A-Za-z_]\w*\+?=/g;
// A shell flag whose next word is a command, so a quote there opens a script and not a value.
const SCRIPT_FLAG = /(?:^|\s)(?:-[a-z]*c|\/[ck]|-command)\s+$/i;
// cmd.exe `set NAME=value` takes the value up to the next operator, spaces included.
const SET_PREFIX = /(?:^|[\s&|(])set\s+$/i;
const PREFIX_CHARS = 16;

// The end of the value that starts at `from`. With `closing`, the value ends at that quote.
// Otherwise it ends at a space or an operator outside quotes and brackets.
function valueEnd(text, from, closing) {
  let quote = closing;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (char === "\\" && quote !== "'") {
      i++;
    } else if (quote) {
      if (char !== quote) continue;
      if (closing) return i;
      quote = "";
    } else if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "(" || char === "{") {
      depth++;
    } else if ((char === ")" || char === "}") && depth > 0) {
      depth--;
    } else if (depth === 0 && /[\s;&|<>)]/.test(char)) {
      return i;
    }
  }
  return text.length;
}

// Keeps the name of each inline assignment and drops its value.
function dropAssignedValues(text) {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (match.index < done) continue;
    const from = match.index + match[0].length;
    const before = (end) => text.slice(Math.max(0, end - PREFIX_CHARS), end);
    const opener = /["']/.test(text[match.index - 1] ?? "") ? text[match.index - 1] : "";
    const quoted = opener && !SCRIPT_FLAG.test(before(match.index - 1)) ? opener : "";
    let end;
    if (!quoted && SET_PREFIX.test(before(match.index))) {
      const operator = /[&|\r\n]/g;
      operator.lastIndex = from;
      end = operator.exec(text)?.index ?? text.length;
    } else {
      end = valueEnd(text, from, quoted);
    }
    if (end > from) {
      out += `${text.slice(done, from)}...`;
      done = end;
    }
  }
  return out + text.slice(done);
}

const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The end of a path segment, so a home never matches the start of a longer name.
const SEGMENT_END = "(?=$|[\\\\/\\s\"'`;:,&|<>()=\\]}\\[{*?])";

// The pattern of one home directory, with either slash, and in the Git Bash drive form. Null for a
// file system root and for a relative path.
function homePattern(home) {
  const segments = home.split(/[\\/]+/).filter(Boolean);
  const drive = /^[A-Za-z]:$/.test(segments[0] ?? "") ? segments.shift()[0] : "";
  if (segments.length === 0 || (!drive && !/^[\\/]/.test(home))) return null;
  const path = segments.map(escapePattern).join("[\\\\/]+");
  const root = drive
    ? `(?:${drive}:|(?<![\\\\/])[\\\\/]+${drive})[\\\\/]+`
    : "(?<![\\\\/])[\\\\/]+";
  return new RegExp(`${root}${path}${SEGMENT_END}`, process.platform === "win32" ? "gi" : "g");
}

// One user name segment. A name with a space counts only when a separator follows it.
const NAME_WORD = "[^\\\\/\\s\"'`;:,&|<>()=]+";
const USER_NAME = `${NAME_WORD}(?:(?: (?!-)${NAME_WORD})+(?=[\\\\/])|)`;
// A path with no drive starts only at a delimiter or after a short flag, so a relative path such
// as `tests/home/x` stays whole.
const PATH_START = "(?<=^|[\\s\"'`=:;,(<>&|\\[{@]|(?:^|\\s)-[A-Za-z])";
const USER_HOMES = [
  new RegExp(`[A-Za-z]:[\\\\/]+[Uu][Ss][Ee][Rr][Ss][\\\\/]+${USER_NAME}`, "g"),
  new RegExp(`${PATH_START}(?:[\\\\/]+[A-Za-z](?=[\\\\/]))?[\\\\/]+Users[\\\\/]+${USER_NAME}`, "g"),
  new RegExp(`${PATH_START}/+home/+${USER_NAME}`, "g"),
];

function replaceHomes(text) {
  const homes = [homedir(), process.env.HOME, process.env.USERPROFILE]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const patterns = [...homes.map(homePattern).filter(Boolean), ...USER_HOMES];
  return patterns.reduce((out, pattern) => out.replace(pattern, "~"), text);
}

// One readable line for an argument vector. An argument that is one assignment loses its value
// whole, unless it is the script of a shell flag.
function vectorLine(command, args) {
  return [command, ...args]
    .map((arg, index, all) => {
      let text = redactAndClean(String(arg));
      const script = SCRIPT_FLAG.test(`${all[index - 1] ?? ""} `);
      const assignment = /^([A-Za-z_]\w*\+?=)[\s\S]/.exec(text);
      if (assignment && !script) text = `${assignment[1]}...`;
      return /\s/.test(text) || text === "" ? `"${text.replaceAll('"', '\\"')}"` : text;
    })
    .join(" ");
}

/**
 * The command of a slot holder as text that is safe to store and print: one line of at most 200
 * characters plus `...`, with no control character, secret-named environment value, inline
 * assignment value, or home path. A second call returns the same text. Never throws; a command
 * that cannot be made safe gives an empty string.
 */
export function slotCommandText(command, args) {
  try {
    if (typeof command !== "string") return "";
    const line =
      args === undefined ? redactAndClean(command) : vectorLine(command, args.map(String));
    const flat = oneLine(replaceHomes(dropAssignedValues(line))).replace(/\p{Cc}/gu, "");
    // A removed character can join the text around it into a value.
    const safe = redactAndClean(flat);
    if (safe.length <= MAX_COMMAND_CHARS) return safe;
    // The cut and the ellipsis can form a value, so the cut text is redacted again.
    const cut = safe.slice(0, MAX_COMMAND_CHARS).replace(/[\uD800-\uDBFF]$/, "");
    return redactEnvSecrets(`${cut}...`, undefined, { shrink: true });
  } catch {
    return "";
  }
}

/**
 * The report of one missed slot: the measured wait, and the holder that the wait last saw.
 * `holder` is `{ index, owner, others }` with a null `owner` for an unreadable record, or null
 * when no pass saw a holder.
 */
export function describeSlotMiss(holder, waitedMs) {
  const waited = `waited ${(waitedMs / 1000).toFixed(1)}s`;
  if (holder === null) return `${waited}; no holder was seen`;
  const { index, owner, others } = holder;
  const more = others > 0 ? ` (and ${others} other held slot${others > 1 ? "s" : ""})` : "";
  const seen = `${waited}; last seen holder: slot ${index}${more}`;
  if (owner === null) return `${seen}, unreadable record`;
  const command = slotCommandText(owner.command);
  return command
    ? `${seen}, pid ${owner.pid}, command: ${command}`
    : `${seen}, pid ${owner.pid} (no command in its record)`;
}
