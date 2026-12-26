// The holder of a test slot as text (ADR 0347): the command that its slot record holds, and the
// line that a waiter reports when it wins no slot.
import { homedir } from "node:os";
import { oneLine } from "./error-message.mjs";
import { redactAndClean, redactEnvSecrets } from "./redact.mjs";

const MAX_COMMAND_CHARS = 200;

// The inline assignments that lose their value: `NAME=value` at a token start in a shell string, in
// the script argument of a shell, or as one whole vector argument, and cmd.exe `set NAME=value`. An
// assignment in another language, in a file, or built by an expansion does not count, because the
// text alone cannot identify it.

// `NAME=` at a token start: the start of the text, or after a space, a quote, or a shell operator.
const ASSIGNMENT = /(?<=^|[\s"'`;&|({])[A-Za-z_]\w*\+?=/g;
const WHOLE_ASSIGNMENT = /^([A-Za-z_]\w*\+?=)([\s\S]*)$/;
const SHELL = "(?:sh|bash|dash|zsh|ksh|cmd|powershell|pwsh)(?:\\.exe)?";
const COMMAND_FLAG = "(?:-[a-z]*c|/[ck]|-command)";
// The text before a quote that opens the script of a known shell.
const SCRIPT_OPENER = new RegExp(
  `(?:^|[\\s"'\\\\/;&|(])${SHELL}["']?(?:\\s+[-/][\\w-]+)*\\s+${COMMAND_FLAG}\\s+$`,
  "i",
);
const SHELL_WORD = new RegExp(`(?:^|[\\\\/])${SHELL}$`, "i");
const FLAG_WORD = new RegExp(`^${COMMAND_FLAG}$`, "i");
const SET_PREFIX = /(?:^|[\s&|(@"'])set\s+$/i;
const PREFIX_CHARS = 200;
// What can follow the closing quote of a value, and of a `set "NAME=value"`.
const CLOSED = /^(?:$|[\s;&|<>)]|["'](?=$|[\s;&|<>)]))/;
const SET_CLOSED = /^["']?[^\S\r\n]*(?:$|[&|)\r\n])/;

// The end of a value inside the quote that opens before its name: the closing quote, or the end of
// the text when that quote is in doubt.
function quotedEnd(text, from, quote, closed) {
  const close = text.indexOf(quote, from);
  const sure = close >= 0 && !/[\\^`]/.test(text[close - 1]) && closed.test(text.slice(close + 1));
  return sure ? close : text.length;
}

// The end of any other value: the first space or operator outside quotes, or the end of the text
// when an escape, an expansion, a bracket, or an open quote puts that end in doubt.
function wordEnd(text, from) {
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (/[\s;&|<>)]/.test(char)) return i;
    if (char === '"' || char === "'") {
      const close = text.indexOf(char, i + 1);
      if (close < 0 || /[\\^`]/.test(text[close - 1])) break;
      if (/\$\(|`/.test(text.slice(i + 1, close))) break;
      i = close;
    } else if (/[`({]/.test(char)) {
      break;
    } else if (/[\\^]/.test(char) && /[\s"'`;&|<>()]/.test(text[i + 1] ?? "")) {
      break;
    }
  }
  return text.length;
}

// cmd.exe `set` takes the value up to the next operator outside double quotes, spaces included.
function setEnd(text, from) {
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === "^") break;
    else if (!quoted && /[&|\r\n]/.test(text[i])) return i;
  }
  return text.length;
}

// Keeps the name of each inline assignment and drops its value. `openSet` is true when a `set` value
// reaches the end of the text, so that the words after it belong to the value too.
function dropAssignedValues(text) {
  let out = "";
  let done = 0;
  let openSet = false;
  const before = (end) => text.slice(Math.max(0, end - PREFIX_CHARS), end);
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (match.index < done) continue;
    const from = match.index + match[0].length;
    const at = match.index - 1;
    const quote = /["']/.test(text[at] ?? "") && !SCRIPT_OPENER.test(before(at)) ? text[at] : "";
    let end;
    if (quote) {
      end = quotedEnd(text, from, quote, SET_PREFIX.test(before(at)) ? SET_CLOSED : CLOSED);
    } else if (SET_PREFIX.test(before(match.index))) {
      end = setEnd(text, from);
      openSet ||= end === text.length;
    } else {
      end = wordEnd(text, from);
    }
    if (end > from) {
      out += `${text.slice(done, from)}...`;
      done = end;
    }
  }
  return { text: out + text.slice(done), openSet };
}

// True when `words[index]` is the script of a known shell: a command flag stands before it, and only
// flags stand between the shell and that flag.
function isScript(words, index) {
  if (!FLAG_WORD.test(words[index - 1] ?? "")) return false;
  let at = index - 2;
  while (at >= 0 && !SHELL_WORD.test(words[at]) && /^[-/][\w-]+$/.test(words[at])) at--;
  return at >= 0 && SHELL_WORD.test(words[at]);
}

// One readable line for an argument vector. Each argument loses its assigned values before the join
// quotes it, so no added quote reaches the parser.
function vectorLine(command, args) {
  const words = [command, ...args].map((arg) => redactAndClean(String(arg)));
  const parts = [];
  let inSet = false;
  for (const [index, word] of words.entries()) {
    // The words after an open `set` value belong to it, up to an operator.
    if (inSet && !/^[&|]+$/.test(word)) continue;
    const whole = isScript(words, index) ? null : WHOLE_ASSIGNMENT.exec(word);
    let text;
    if (whole) {
      text = `${whole[1]}${whole[2] ? "..." : ""}`;
      inSet = /^set$/i.test(words[index - 1] ?? "");
    } else {
      ({ text, openSet: inSet } = dropAssignedValues(word));
    }
    parts.push(/\s/.test(text) || text === "" ? `"${text.replaceAll('"', '\\"')}"` : text);
  }
  return parts.join(" ");
}

// The home paths that become `~`: the home directory of the current user in either slash form and
// in the Git Bash drive form, and `<drive>:\Users\<name>`, `/<drive>/Users/<name>`,
// `/Users/<name>`, and `/home/<name>`. A path outside these shapes does not count, because the text
// alone cannot identify it.

// The end of a path segment, so a home never matches the start of a longer name.
const SEGMENT_END = "(?=$|[\\\\/\\s\"'`;:,&|<>()=\\]}\\[{*?])";

const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The pattern of one home directory. A home with a drive matches in any case. Null for a file system
// root and for a relative path.
function homePattern(home) {
  const segments = home.split(/[\\/]+/).filter(Boolean);
  const drive = /^[A-Za-z]:$/.test(segments[0] ?? "") ? segments.shift()[0] : "";
  if (segments.length === 0 || (!drive && !/^[\\/]/.test(home))) return null;
  const path = segments.map(escapePattern).join("[\\\\/]+");
  const root = drive
    ? `(?:${drive}:|(?<![\\\\/])[\\\\/]+${drive})[\\\\/]+`
    : "(?<![\\\\/])[\\\\/]+";
  const flags = drive || process.platform === "win32" ? "gi" : "g";
  return new RegExp(`${root}${path}${SEGMENT_END}`, flags);
}

// A path with no drive letter and colon starts only at a delimiter or after a short flag, so a
// relative path such as `tests/home/x` stays whole.
const PATH_START = "(?<=^|[\\s\"'`=:;,(<>&|\\[{@]|(?:^|\\s)-[A-Za-z])";
// Each user directory shape up to the user name.
const USER_PREFIXES = [
  /[A-Za-z]:[\\/]+users[\\/]+/gi,
  new RegExp(`${PATH_START}[\\\\/]+[A-Za-z][\\\\/]+users[\\\\/]+`, "gi"),
  new RegExp(`${PATH_START}[\\\\/]+Users[\\\\/]+`, "g"),
  new RegExp(`${PATH_START}/+home/+`, "g"),
];
const NAME_WORD = "[^\\\\/\\s\"'`;:,&|<>()=]+";
// A user name outside quotes. A name with a space counts only when a separator follows it.
const BARE_NAME = new RegExp(`${NAME_WORD}(?:(?: (?!-)${NAME_WORD})+(?=[\\\\/])|)`, "y");

// The quote that is open at each position of `text`: `"`, `'`, their escaped forms, or none.
function openQuotes(text) {
  const at = [];
  let open = "";
  for (const [token] of text.matchAll(/\\["']|[\s\S]/g)) {
    for (let i = 0; i < token.length; i++) at.push(open);
    if (!open && /["']$/.test(token)) open = token;
    else if (token === open) open = "";
  }
  return at;
}

// Every `[start, end)` of a home path in `text`, sorted by start. Inside quotes a user name goes to
// the next separator or to the closing quote.
function homeRanges(text) {
  const ranges = [homedir(), process.env.HOME, process.env.USERPROFILE]
    .filter(Boolean)
    .map(homePattern)
    .filter(Boolean)
    .flatMap((pattern) => [...text.matchAll(pattern)])
    .map((match) => [match.index, match.index + match[0].length]);
  const quotes = openQuotes(text);
  for (const match of USER_PREFIXES.flatMap((pattern) => [...text.matchAll(pattern)])) {
    const quote = quotes[match.index];
    const name = quote ? new RegExp(`[^\\\\/\\r\\n"${quote.at(-1)}]+`, "y") : BARE_NAME;
    name.lastIndex = match.index + match[0].length;
    if (name.exec(text)) ranges.push([match.index, name.lastIndex]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

// Replaces each home path with `~`. Overlapping matches become one.
function replaceHomes(text) {
  let out = "";
  let done = 0;
  for (const [start, end] of homeRanges(text)) {
    if (start >= done) out += `${text.slice(done, start)}~`;
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

/**
 * The command of a slot holder as text to store and print: one line of at most 200 characters plus
 * `...`, with no control character. It redacts the values of secret-named environment variables,
 * drops the values of the inline assignments, and replaces the home paths, as bounded above. Never
 * throws; a command that cannot be processed gives an empty string.
 */
export function slotCommandText(command, args) {
  try {
    if (typeof command !== "string") return "";
    const line =
      args === undefined
        ? dropAssignedValues(redactAndClean(command)).text
        : vectorLine(command, args);
    const flat = oneLine(replaceHomes(line)).replace(/\p{Cc}/gu, "");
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
