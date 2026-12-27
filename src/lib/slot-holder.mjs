// The holder of a test slot as text (ADR 0347): the command that its slot record holds, and the
// line that a waiter reports when it wins no slot.
import { homedir } from "node:os";
import { oneLine } from "./error-message.mjs";
import { redactAndClean, redactEnvSecrets } from "./redact.mjs";

const MAX_COMMAND_CHARS = 200;

// A braced PowerShell `env:` name after its `$`. It holds no brace, so a scan stops at the next one.
const BRACED_ENV = String.raw`\{[Ee][Nn][Vv]:[A-Za-z_][^{}=\r\n]*\}`;
const ENV_NAME = String.raw`(?:[Ee][Nn][Vv]:[A-Za-z_]\w*|${BRACED_ENV})`;
// The inline assignments that lose their value are `NAME=value` and `NAME+=value`, where no letter,
// digit, `_`, `-`, or `.` stands before NAME. PowerShell `$env:NAME = value` and
// `${env:NAME} = value` count too. A literal NAME directly before the `=` counts, as in
// `${P}KEY=v` and `$P=v`. With no literal NAME there, as in `${P}=v`, an assignment does not count.
// An assignment that a file or program code builds does not count.
const ASSIGNMENT = new RegExp(
  String.raw`\$${ENV_NAME}[^\S\r\n]*\+?=[^\S\r\n]*|(?<![\p{L}\p{N}_.-])[A-Za-z_]\w*\+?=`,
  "gu",
);
// A PowerShell env assignment over several words: quotes and escapes can stand before its `=`.
// `NO_VALUE` follows the name in a word with no value. A pair of quotes is a value.
const SPLIT_ASSIGNMENT = new RegExp(String.raw`(\$${ENV_NAME})[\s"'\\\x60]*\+?=[^\S\r\n]*`, "g");
const NO_VALUE = /^[\s"'\\`]*(?:\+?=[\s"'\\`]*)?$/;
const EMPTY_STRING = /(["'])[\s\\`]*\1/;
// Each shell family: its names, its command flag, a flag of its own, and the options that take one
// separate argument. Any other word before the command flag means that no script follows.
const SHELLS = [
  {
    names: "sh|bash|dash|zsh|ksh",
    command: /^-(?![A-Za-z]*[oO])[A-Za-z]*c[A-Za-z]*$/,
    flag: /^(?:[-+][A-Za-z]+|--[\w-]+)$/,
    valued: /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/,
  },
  {
    names: "powershell|pwsh",
    command: /^(?:--?|\/)(?:c|command|cwa|commandwithargs)$/i,
    // `-File` ends the options.
    flag: /^(?:--?|\/)(?!(?:f|file)$)[a-z]+$/i,
    valued:
      /^(?:--?|\/)(?:wd|workingdirectory|ex|ep|executionpolicy|o|of|outputformat|inp|if|inputformat|w|windowstyle|config|configurationname|configurationfile|custompipename|settings|settingsfile|e|ec|encodedcommand|v|version|psconsolefile)$/i,
    // The words after the command flag are one script.
    joins: true,
  },
  { names: "cmd", command: /^\/[ck]$/i, flag: /^\/[a-z](?::\w+)?$/i },
].map((shell) => ({ ...shell, name: new RegExp(`^(?:${shell.names})(?:\\.exe)?$`, "i") }));
// A shell name in a shell text, a path or a quoted path included. The second group is the quote or
// escaped quote that closes the name.
const SHELL_IN_TEXT = new RegExp(
  `(?<![^\\s"'\\\\/;&|(\`<>){=])((?:${SHELLS.map((shell) => shell.names).join("|")})(?:\\.exe)?)(\\\\?["'])?(?=\\s)`,
  "gi",
);
// The characters before a shell name that count only in the `afterSyntax` read.
const SYNTAX_START = /[`<>){=]/;
// The next word of a shell text, quoted parts included. An operator or a lone quote is its own word.
const WORD = /\s*((?:"[^"]*"|'[^']*'|[^\s"';&|<>()]+)+|\S)/gy;
// A word in quotes or in escaped quotes. The second group is its text.
const QUOTED_WORD = /^(\\?["'])([^]*)\1$/;
const SPACE = /\s+/y;
const GAP = /[^\S\r\n]*/y;
// A pipe or a redirect inside a PowerShell statement, with the `&` that can follow it.
const STATEMENT_STEP = /[|<>](?:\s*&)?/y;
// The start of an expression. Another value is a command.
const EXPRESSION_START = /^(?:["'$[@+!,\d-]|\.\d)/;
// What ends a line so that the next line continues it. A command takes a word such as `-Raw` or
// `src/` as an argument, so only a list, a pipe, or a redirect continues it.
const EXPRESSION_OPEN = /(?:[-+*/%,.|<>=?:!]|-[A-Za-z]{1,20})$/;
const COMMAND_OPEN = /[,|<>]$/;
// The start of a PowerShell here-string, which ends at its quote and `@` at the start of a line.
const HERE_STRING = /@["'][^\S\r\n]*[\r\n]/y;
// A pipe that continues the statement after white space and at most 20 comments. A pipe after more
// than 200 characters of a comment is not in the stored text.
const NEXT_PIPE = /\s*(?:(?:#[^\r\n]{0,200}[\r\n]|<#(?:[^#]|#(?!>)){0,200}#>)\s*){0,20}(?=\|)/y;
const SET_PREFIX = /(?:^|[\s&|()@"'])set\s+$/i;
const PREFIX_CHARS = 200;
// What can follow the quote that closes a script, a value, and a `set "NAME=value"`.
const SCRIPT_CLOSED = /^(?:$|[\s;&|<>)])/;
const CLOSED = /^(?:$|[\s;&|<>)]|["'](?=$|[\s;&|<>)]))/;
const SET_CLOSED = /^["']?[^\S\r\n]*(?:$|[&|)\r\n])/;

const before = (text, end) => text.slice(Math.max(0, end - PREFIX_CHARS), end);

const shellOf = (word) => SHELLS.find((shell) => shell.name.test(word.split(/[\\/]/).at(-1)));

// The position of the command flag of `shell` in `words`, the `[position, word]` pairs that follow
// the shell name, or null. Only options of the shell can stand before that flag. The flag tests read
// each word through `read`. `walked` holds the positions that an earlier call for the same shell
// and `read` passed, so their result is already known.
function commandFlag(shell, words, walked = new Set(), read = (word) => word) {
  let isValue = false;
  for (const [at, word] of words) {
    const name = read(word);
    if (isValue) {
      if (/^[;&|<>()"']$/.test(word)) return null;
      isValue = false;
    } else if (shell.valued?.test(name)) isValue = true;
    else if (shell.command.test(name)) return at;
    else if (!shell.flag.test(name)) return null;
    if (!isValue) {
      if (walked.has(at)) return null;
      walked.add(at);
    }
  }
  return null;
}

// The words of a shell text from `from`, each with the position after it.
function* wordsFrom(text, from) {
  WORD.lastIndex = from;
  for (const match of text.matchAll(WORD)) yield [match.index + match[0].length, match[1]];
}

const unquoted = (word) => word.replace(QUOTED_WORD, "$2");

// The positions of a shell text where the script of a known shell starts, each with its shell. An
// `extended` read also takes a quoted command flag, and a shell name that an escaped quote closes.
// An `afterSyntax` read also takes a shell name after a `SYNTAX_START` character.
// The start of an escaped spelling is `nested`: it counts only inside another script.
function scriptStarts(text, extended, afterSyntax) {
  const starts = new Map();
  const walkedBy = () => new Map(SHELLS.map((shell) => [shell, new Set()]));
  const walked = walkedBy();
  const walkedUnquoted = walkedBy();
  for (const match of text.matchAll(SHELL_IN_TEXT)) {
    if (!afterSyntax && SYNTAX_START.test(text[match.index - 1] ?? "")) continue;
    const from = match.index + match[0].length;
    const shell = shellOf(match[1]);
    const escapedName = match[2]?.startsWith("\\") === true;
    let nested = false;
    let flagEnd = escapedName ? null : commandFlag(shell, wordsFrom(text, from), walked.get(shell));
    if (flagEnd === null && extended) {
      const words = wordsFrom(text, from);
      flagEnd = commandFlag(shell, words, walkedUnquoted.get(shell), unquoted);
      if (flagEnd === null) continue;
      const flagTail = text.slice(flagEnd - 2, flagEnd);
      // A bare flag counts only after a shell name in escaped quotes.
      if (!escapedName && !/["']$/.test(flagTail)) continue;
      nested = escapedName || /\\["']$/.test(flagTail);
    }
    if (flagEnd === null) continue;
    SPACE.lastIndex = flagEnd;
    // A shell name in an option value reaches the same script, so the first shell keeps it.
    if (SPACE.test(text) && !starts.has(SPACE.lastIndex)) {
      starts.set(SPACE.lastIndex, nested ? { ...shell, nested } : shell);
    }
  }
  return starts;
}

// For each position of a shell text: `open` holds the quote around it as `{ mark, at }`, or null.
// `script` holds the quote that opens the shell script around it, or "". A script quote does not
// count as open, so the script reads as shell text. `joins` is true where that script is PowerShell.
// `extended` and `afterSyntax` are those of `scriptStarts`.
function shellQuotes(text, extended, afterSyntax) {
  const open = [];
  const script = [];
  const joins = [];
  const starts = scriptStarts(text, extended, afterSyntax);
  let quote = null;
  let outer = "";
  let powerShell = false;
  for (const match of text.matchAll(/\\["']|[\s\S]/g)) {
    const [token] = match;
    for (let i = 0; i < token.length; i++) {
      open.push(quote);
      script.push(outer);
      joins.push(powerShell);
    }
    if (quote) {
      if (token === quote.mark) quote = null;
    } else if (token === outer && SCRIPT_CLOSED.test(text.slice(match.index + token.length))) {
      outer = "";
    } else if (/["']$/.test(token)) {
      const start = starts.get(match.index);
      if (!outer && start && !start.nested) {
        outer = token;
        powerShell = start.joins === true;
      } else quote = { mark: token, at: match.index };
    }
  }
  script.push(outer);
  return { open, script, joins, starts };
}

// The words of the script at `from`, as `[start, end]` pairs, up to the operator or the line break
// that ends its command.
function scriptWords(text, from) {
  const words = [];
  let last = from;
  for (const [end, word] of wordsFrom(text, from)) {
    const start = end - word.length;
    if (/^[;&|)]$/.test(word)) break;
    if (/[\r\n]/.test(text.slice(last, start)) && !/[\\`^]/.test(text[last - 1])) break;
    words.push([start, end]);
    last = end;
  }
  return words;
}

// True when `word` holds no value after the name that ends at `nameEnd`. The quote that closes the
// word is no part of a value.
function holdsNoValue(word, nameEnd) {
  const tail = word.slice(nameEnd);
  if (!NO_VALUE.test(tail)) return false;
  const equals = word.indexOf("=", nameEnd);
  if (equals < 0) return true;
  let value = word.slice(equals + 1);
  const closes = /["']$/.test(value) && word.slice(0, equals).split(word.at(-1)).length % 2 === 0;
  if (closes) value = value.slice(0, -1);
  return !EMPTY_STRING.test(value);
}

// The PowerShell `$env:` assignments whose value is in a later word of their script, in text order,
// each as `{ at, end }`: the position after its `=` and the end of its script. A call inside a quote
// that is no script gives none.
function splitAssignments(text, { open, script, starts }) {
  const found = [];
  // Each word and each closing quote is searched once. A script closes where `script` turns empty.
  const read = new Map();
  let closing = 0;
  for (const [from, shell] of starts) {
    const mark = script[from];
    if (!shell.joins || open[from] || (shell.nested && !mark)) continue;
    if (from < (read.get(mark) ?? 0)) continue;
    if (mark && from >= closing) closing = script.indexOf("", from) - mark.length;
    if (closing < 0) closing = text.length;
    const words = scriptWords(mark ? text.slice(0, closing) : text, from);
    if (words.length === 0) continue;
    const end = words.at(-1)[1];
    read.set(mark, end);
    SPLIT_ASSIGNMENT.lastIndex = from;
    let at = 0;
    for (const match of text.slice(0, end).matchAll(SPLIT_ASSIGNMENT)) {
      while (words[at][1] <= match.index) at++;
      if (at === words.length - 1) break;
      const [start, stop] = words[at];
      if (holdsNoValue(text.slice(start, stop), match.index + match[1].length - start)) {
        found.push({ at: match.index + match[0].length, end });
      }
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

// The end of a value inside an open quote: the closing quote, or the end of the text when that
// quote is in doubt.
function quotedEnd(text, from, mark, closed) {
  const close = text.indexOf(mark, from);
  const sure =
    close >= 0 && !/[\\^`]/.test(text[close - 1]) && closed.test(text.slice(close + mark.length));
  return sure ? close : text.length;
}

// True when the quote that closes `script` stands at `at`.
const closesScript = (text, at, script) =>
  script !== "" &&
  text.startsWith(script, at) &&
  SCRIPT_CLOSED.test(text.slice(at + script.length));

// The end of an unquoted value: the first space or operator outside quotes, or the quote that closes
// the script. It is the end of the text when an escape, an expansion, a bracket, or an open quote
// puts that end in doubt. `hereStrings` is true for a word of a PowerShell statement.
function wordEnd(text, from, script, hereStrings = false) {
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (/[\s;&|<>)]/.test(char)) return i;
    if (closesScript(text, i, script)) return i;
    HERE_STRING.lastIndex = i;
    if (hereStrings && HERE_STRING.test(text)) {
      const close = text.indexOf(`\n${text[i + 1]}@`, i);
      if (close < 0) break;
      i = close + 2;
    } else if (char === '"' || char === "'") {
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

// The end of the PowerShell statement whose value starts at `from`. White space and a comment before
// that end stay in the text. It is the end of the text when the end is in doubt.
function statementEnd(text, from, script) {
  let command = !EXPRESSION_START.test(text.slice(from, from + 2));
  let stop = wordEnd(text, from, script, true);
  while (stop > from) {
    GAP.lastIndex = stop;
    GAP.test(text);
    let at = GAP.lastIndex;
    const line = text.slice(Math.max(from, stop - PREFIX_CHARS), stop);
    const open = (command ? COMMAND_OPEN : EXPRESSION_OPEN).test(line);
    if (!open && /[\r\n#]/.test(text[at] ?? "")) {
      NEXT_PIPE.lastIndex = at;
      if (!NEXT_PIPE.test(text)) return stop;
      at = NEXT_PIPE.lastIndex;
    }
    SPACE.lastIndex = at;
    if (SPACE.test(text)) at = SPACE.lastIndex;
    if (at >= text.length) return stop;
    if (text[at] === "#") return text.length;
    if (/[;)}&]/.test(text[at]) || text.startsWith("||", at)) return stop;
    if (closesScript(text, at, script)) return stop;
    STATEMENT_STEP.lastIndex = at;
    // A command follows a pipe, and a file name follows a redirect.
    const step = STATEMENT_STEP.test(text);
    command ||= step;
    stop = step ? STATEMENT_STEP.lastIndex : wordEnd(text, at, script, true);
  }
  return stop;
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

// Keeps the name of each `ASSIGNMENT` match and drops its value. A `raw` text is a vector argument
// that is no script: no shell reads it, so an unquoted value runs to its end. `powerShell` is true
// for a vector argument that is a PowerShell script.
//
// `openSet` is true when a `set` value reaches the end of the text. The words after it then belong to
// the value too. `cut` is true when a value in a later script word drops all that follows its `=`. An
// earlier value that already drops to the end of that script gives no `cut`.
function dropAssignedValues(text, raw, powerShell) {
  const quotes = shellQuotes(text);
  const { open, script, joins } = quotes;
  // The other reads add later-word cuts only. Value ends and home paths keep the first read. The cuts
  // of each read stay, because an added script quote can hide one of them.
  const splits = raw
    ? []
    : [
        quotes,
        shellQuotes(text, true),
        shellQuotes(text, false, true),
        shellQuotes(text, true, true),
      ]
        .flatMap((reading) => splitAssignments(text, reading))
        .sort((a, b) => a.at - b.at);
  let next = 0;
  let out = "";
  let done = 0;
  // The end of the last value by the shell rules. A `set` or a cut inside a statement still counts.
  let valueEnd = 0;
  let openSet = false;
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (match.index < valueEnd) continue;
    const from = match.index + match[0].length;
    if (from >= splits[next]?.at) break;
    const quote = open[match.index];
    const inside = match.index < done;
    let stop = 0;
    let end;
    if (quote) {
      const closed = SET_PREFIX.test(before(text, quote.at)) ? SET_CLOSED : CLOSED;
      end = quotedEnd(text, from, quote.mark, closed);
    } else if (raw) {
      end = text.length;
    } else if (SET_PREFIX.test(before(text, match.index))) {
      end = setEnd(text, from);
      openSet ||= end === text.length;
    } else {
      const mark = script[match.index];
      end = wordEnd(text, from, mark);
      // Only the PowerShell env forms start with `$`.
      if (!inside && match[0].startsWith("$") && (mark ? joins[match.index] : powerShell)) {
        stop = statementEnd(text, from, mark);
      }
    }
    if (end > from) {
      if (!inside) out += `${text.slice(done, from)}...`;
      valueEnd = end;
      done = Math.max(done, end, stop);
      while (splits[next]?.end <= valueEnd) next++;
    }
  }
  const split = splits[next];
  const cut = split !== undefined;
  if (!cut) out += text.slice(done);
  else if (done < split.at) out += `${text.slice(done, split.at)}...`;
  return { text: out, openSet, cut };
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

// The end of the user name that starts at `from`, or `from` when none starts there. In a `raw` text,
// it ends at a slash. Inside quotes, it ends at a slash or the matching quote. Else it ends at a
// slash, white space, a quote, or an operator. At the start of a script, the next words on its line
// belong to it too, up to a word that starts with `-` or `$`, or that holds `=`.
function nameEnd(text, from, raw, quote, startsScript) {
  let name = /[^\\/\s"'`;&|<>()]+/y;
  if (raw) name = /[^\\/]+/y;
  else if (quote) name = new RegExp(`[^\\\\/${quote.mark.at(-1)}]+`, "y");
  name.lastIndex = from;
  if (!name.test(text)) return from;
  let end = name.lastIndex;
  while (startsScript && !raw && !quote) {
    GAP.lastIndex = end;
    GAP.test(text);
    name.lastIndex = GAP.lastIndex;
    const word = name.exec(text)?.[0];
    if (!word || /^[-$]|=/.test(word)) break;
    end = name.lastIndex;
  }
  return end;
}

// The `[start, end)` ranges of the home paths in `text`, sorted by start. `isScript` is true for a
// vector argument that is a script.
function homeRanges(text, raw, isScript) {
  const ranges = [homedir(), process.env.HOME, process.env.USERPROFILE]
    .filter(Boolean)
    .map(homePattern)
    .filter(Boolean)
    .flatMap((pattern) => [...text.matchAll(pattern)])
    .map((match) => [match.index, match.index + match[0].length]);
  const { open, script } = shellQuotes(text);
  for (const match of USER_PREFIXES.flatMap((pattern) => [...text.matchAll(pattern)])) {
    const at = match.index;
    let first = at;
    while (/\s/.test(text[first - 1] ?? "")) first--;
    const startsScript = script[at] ? script[first - 1] === "" : isScript && first === 0;
    const from = at + match[0].length;
    const end = nameEnd(text, from, raw, open[at], startsScript);
    if (end > from) ranges.push([at, end]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

// Replaces the ranges of `homeRanges` with `~`. Overlapping ranges become one.
function replaceHomes(text, raw, isScript) {
  let out = "";
  let done = 0;
  for (const [start, end] of homeRanges(text, raw, isScript)) {
    if (start >= done) out += `${text.slice(done, start)}~`;
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

// The vector words that are the script of a known shell, as a map from index to shell.
function vectorScripts(words) {
  const scripts = new Map();
  for (const [at, word] of words.entries()) {
    const shell = shellOf(word);
    if (!shell) continue;
    const flag = commandFlag(shell, words.slice(at + 1).entries());
    if (flag !== null && !scripts.has(at + flag + 2)) scripts.set(at + flag + 2, shell);
  }
  return scripts;
}

const quoted = (text) =>
  /\s/.test(text) || text === "" ? `"${text.replaceAll('"', '\\"')}"` : text;

// One readable line for an argument vector. The assignment and home path rules run on each argument
// before the join quotes it, so no added quote reaches them.
function vectorLine(command, args) {
  const words = [command, ...args].map((arg) => redactAndClean(String(arg)));
  const scripts = vectorScripts(words);
  const parts = [];
  let inSet = false;
  for (const [index, word] of words.entries()) {
    // The words after an open `set` value belong to it, up to an operator.
    if (inSet && !/^[&|]+$/.test(word)) continue;
    const shell = scripts.get(index);
    // A PowerShell script in several words: all that follows the first assignment drops.
    if (shell?.joins && index < words.length - 1) {
      const joined = words
        .slice(index)
        .map((part, offset) => replaceHomes(part, offset > 0, offset === 0))
        .join(" ");
      const first = joined.matchAll(ASSIGNMENT).next().value;
      if (first) {
        parts.push(quoted(`${joined.slice(0, first.index + first[0].length)}...`));
        break;
      }
    }
    const raw = !shell;
    const dropped = dropAssignedValues(word, raw, shell?.joins);
    inSet = dropped.openSet || (/^set$/i.test(words[index - 1] ?? "") && word.includes("="));
    parts.push(quoted(replaceHomes(dropped.text, raw, !raw)));
    if (dropped.cut) break;
  }
  return parts.join(" ");
}

const shellLine = (command) =>
  replaceHomes(dropAssignedValues(redactAndClean(command), false).text, false);

// One line with no control character, the redaction of this process (ADR 0017), and at most
// `MAX_COMMAND_CHARS` characters plus `...`. It parses nothing, and a text that already has this form
// stays unchanged when there is no value to redact.
function boundedLine(text) {
  // A newline and a tab become a space. The other control characters leave no space behind.
  const flat = oneLine(redactAndClean(text).replace(/(?![\n\t])\p{Cc}/gu, ""));
  // A removed character can join the text around it into a value.
  const safe = redactAndClean(flat);
  const cutBefore = safe.length <= MAX_COMMAND_CHARS + 3 && safe.endsWith("...");
  if (safe.length <= MAX_COMMAND_CHARS || cutBefore) return safe;
  // The cut and the ellipsis can form a value, so the cut text is redacted again.
  const cut = safe.slice(0, MAX_COMMAND_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  return redactEnvSecrets(`${cut}...`, undefined, { shrink: true });
}

// The text that `make` returns, or an empty string when it throws.
function textOrEmpty(make) {
  try {
    return make();
  } catch {
    return "";
  }
}

/**
 * The command of a slot holder as the text to store: one line of at most 200 characters plus `...`,
 * with no control character. It applies the redaction of ADR 0017 (a secret-named value of 8
 * characters or more), and the assignment and home path rules within the bounds above. Never
 * throws; a command that is no string or cannot be processed gives an empty string.
 */
export function slotCommandText(command, args) {
  if (typeof command !== "string") return "";
  return textOrEmpty(() =>
    boundedLine(args === undefined ? shellLine(command) : vectorLine(command, args)),
  );
}

/**
 * The report of one missed slot: the measured wait, and the holder that the wait last saw.
 * `holder` is `{ index, owner, others }` with a null `owner` for an unreadable record, or null
 * when no pass saw a holder. The stored command is not parsed again: the writer of the record
 * already applied the rules of `slotCommandText`.
 */
export function describeSlotMiss(holder, waitedMs) {
  const waited = `waited ${(waitedMs / 1000).toFixed(1)}s`;
  if (holder === null) return `${waited}; no holder was seen`;
  const { index, owner, others } = holder;
  const more = others > 0 ? ` (and ${others} other held slot${others > 1 ? "s" : ""})` : "";
  const seen = `${waited}; last seen holder: slot ${index}${more}`;
  if (owner === null) return `${seen}, unreadable record`;
  const stored = owner.command;
  const command = typeof stored === "string" ? textOrEmpty(() => boundedLine(stored)) : "";
  return command
    ? `${seen}, pid ${owner.pid}, command: ${command}`
    : `${seen}, pid ${owner.pid} (no command in its record)`;
}
