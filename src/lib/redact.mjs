// ADRs 0017 and 0361. Redaction of secret-named environment values, shared by the
// command text, the output tail, and every error text that a CLI entry point prints.
// Only an environment value this long is redacted, because a shorter one matches
// ordinary words and ruins the tail.
const MIN_SECRET_LENGTH = 8;
const SECRET_NAME = /token|secret|passw|key|credential|auth/i;
// Whole name segments only (ADR 0327): a substring match would take in names such as `PATH`.
const SECRET_SEGMENT =
  /(?<![\p{L}\p{Nd}])(?:pat|pass|passphrase|pw|creds|jwt|cookie|dsn|bearer|connection_string)(?![\p{L}\p{Nd}])/iu;
// Shorter than MIN_SECRET_LENGTH, so it cannot hold a value, and it replaces a match that is longer.
const SHRINK_MARKER = "[*]";
// Scans of the text: the first on the input, then one for each marker that can form a value.
const MAX_ROUNDS = 5;
// Rounds that name the variable.
const NAMED_ROUNDS = 2;

/** Yields `[start, end)` of every occurrence of `pattern` in `text`, overlapping ones included. Linear. */
function* occurrences(text, pattern) {
  const fail = Array.from({ length: pattern.length }, () => 0);
  for (let i = 1, k = 0; i < pattern.length; i++) {
    while (k > 0 && pattern[i] !== pattern[k]) k = fail[k - 1];
    if (pattern[i] === pattern[k]) k++;
    fail[i] = k;
  }
  for (let i = 0, k = 0; i < text.length; i++) {
    while (k > 0 && text[i] !== pattern[k]) k = fail[k - 1];
    if (text[i] === pattern[k]) k++;
    if (k === pattern.length) {
      yield [i + 1 - k, i + 1];
      k = fail[k - 1];
    }
  }
}

/** Every occurrence of every pattern in `text`, sorted by start. */
function findHits(text, patterns) {
  const hits = [];
  for (const { name, text: pattern } of patterns) {
    for (const [start, end] of occurrences(text, pattern)) {
      hits.push({ start, end, name });
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

// The hits that hold a character outside every hit of `cover`. Both lists are sorted by start.
function uncovered(hits, cover) {
  const spans = [];
  for (const { start, end } of cover) {
    const last = spans.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  }
  let i = 0;
  return hits.filter(({ start, end }) => {
    while (i < spans.length && spans[i].end <= start) i++;
    return !(i < spans.length && spans[i].start <= start && end <= spans[i].end);
  });
}

/**
 * Merged hits in `text`, sorted by start. A merged hit lists its patterns' names. A `trimmed` hit
 * whose every character lies in `complete` hits or `markers` is dropped (ADR 0361).
 */
function findRuns(text, { complete, trimmed, markers }) {
  const full = findHits(text, complete);
  let partial = findHits(text, trimmed);
  if (partial.length > 0) {
    const cover = [...full, ...findHits(text, markers)].sort((a, b) => a.start - b.start);
    partial = uncovered(partial, cover);
  }
  const hits = [...full, ...partial]
    .sort((a, b) => a.start - b.start)
    .map((hit) => ({ start: hit.start, end: hit.end, names: new Set([hit.name]) }));
  return mergeSortedRuns(hits);
}

function replaceRuns(text, runs, markerOf) {
  let out = "";
  let pos = 0;
  for (const run of runs) {
    out += text.slice(pos, run.start) + markerOf(run);
    pos = run.end;
  }
  return out + text.slice(pos);
}

// The raw value, and its JSON-escaped form when that form does not hold the raw value.
function formsOf(value) {
  const escaped = JSON.stringify(value).slice(1, -1);
  return escaped.includes(value) ? [value] : [value, escaped];
}

/**
 * Replaces each secret-named environment value, raw and JSON-escaped, and also trimmed when it ends
 * in a line break (ADR 0361). Each round finds the occurrences, merges the overlapping ones, and
 * replaces each merged run in one pass, with linear scans of the text. The first two rounds use
 * `[redacted:NAME]`, and a marker that contains a complete value becomes `[*]`. Later rounds use `[*]`, and
 * after 5 rounds text that still holds a value becomes `[*]`, so the cost is bound for any input.
 * The result holds no complete value in either form, a second call returns it unchanged, and
 * `shrink` makes every marker `[*]`. The match is literal text, and a later change of the result
 * can form a value again, so a caller redacts after it.
 * `onReplace` receives the sorted `[start, end, length]` replacements of each scan that makes one.
 * @param {string} text
 * @param {NodeJS.ProcessEnv} env
 * @param {{ shrink?: boolean, onReplace?: (replaced: number[][]) => void }} [options]
 */
export function redactEnvSecrets(text, env = process.env, { shrink = false, onReplace } = {}) {
  // A serialized error holds the escaped text, and a decoder recovers the value from it.
  // An escaped form that holds the raw form adds no match, because the raw match leaves the escape backslash.
  // That shape comes from a value that starts with a quote or a backslash, or ends with a backslash.
  // Guarantee: no complete value survives in the result, raw or escaped.
  // Every occurrence of an input value, or one that a round forms, is replaced in full.
  // Keyed by form text: the first variable in the environment owns a form that two variables share.
  const owners = new Map();
  const endsInBreak = [];
  for (const [name, value] of Object.entries(env)) {
    const secretName = SECRET_NAME.test(name) || SECRET_SEGMENT.test(name);
    if (secretName && typeof value === "string" && value.length >= MIN_SECRET_LENGTH) {
      for (const form of formsOf(value)) {
        if (!owners.has(form)) {
          owners.set(form, name);
        }
      }
      if (/[\r\n]$/.test(value)) endsInBreak.push([name, value.trim()]);
    }
  }
  // ADR 0361: a caller can trim text, so a value that ends in a line break also matches without its
  // outer white space. `findRuns` drops such a hit inside a complete value or a marker, so no variable
  // loses its marker and a present marker stays.
  const trimmedOwners = new Map();
  for (const [name, value] of endsInBreak) {
    if (value.length < MIN_SECRET_LENGTH) continue;
    for (const form of formsOf(value)) {
      if (!trimmedOwners.has(form)) {
        trimmedOwners.set(form, name);
      }
    }
  }
  const toPatterns = (map) => [...map].map(([form, name]) => ({ name, text: form }));
  const patterns = {
    complete: toPatterns(owners),
    trimmed: toPatterns(trimmedOwners),
    markers: [...new Set([...owners.values(), "token"])].map((name) => ({
      name,
      text: `[redacted:${name}]`,
    })),
  };
  const formsByLength = new Map();
  for (const form of owners.keys()) {
    formsByLength.set(form.length, (formsByLength.get(form.length) ?? new Set()).add(form));
  }
  // Only a form no longer than the marker can sit inside it.
  const holdsForm = (marker) => {
    for (const [length, forms] of formsByLength) {
      for (let i = 0; i + length <= marker.length; i++) {
        if (forms.has(marker.slice(i, i + length))) return true;
      }
    }
    return false;
  };
  const markers = new Map();
  const markerFor = (name) => {
    if (!markers.has(name)) {
      // The marker holds the name as the environment reports it.
      const named = `[redacted:${name}]`;
      markers.set(name, holdsForm(named) ? SHRINK_MARKER : named);
    }
    return markers.get(name);
  };
  // With `shrink`, every marker is `[*]`, so the result is never longer than `text`.
  // The second round runs because a marker next to text can form a value.
  // It names the variable, and `[*]` is shorter than the match it replaces.
  // Each distinct marker text of the variables in the run gets one marker.
  // Two variables with one value share one match, named for the first variable in the environment.
  const named = (run) => [...new Set([...run.names].map(markerFor))].join("");

  // For one secret-named variable, the result is byte-identical when no secret run hides a host text or a `token=` prefix.
  // It also needs a value with no final line break, and raw and escaped occurrences that do not overlap.
  // It also needs no complete value in a marker or across a marker and its text.
  //
  // A literal [redacted:token] also counts as a marker when a trimmed secret value occurs in it.
  // With several values, marker text, an overlap, or a hidden host text or `token=` prefix can make the result differ.
  // The differences are not a closed list, and the tests pin examples.
  // The match is on text: a secret that the command derives, encodes, or reads from a file is not found.
  // A later change of the result is a cut, a removal of control characters, or a serialization.
  let out = text;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let runs = findRuns(out, patterns);
    // ADR 0377: a secret run that hides a host text masks later tokens in that run. A hidden token= masks that token.
    runs = mergeRuns(runs, tokenValueSpansToMask(out, runs, { shrink }));
    if (runs.length === 0) {
      return out;
    }
    const markerOf = round < NAMED_ROUNDS && !shrink ? named : () => SHRINK_MARKER;
    onReplace?.(runs.map((run) => [run.start, run.end, markerOf(run).length]));
    out = replaceRuns(out, runs, markerOf);
  }
  // Two exceptions: the escape backslash of a raw match, and text that holds only a piece of a value.
  if (findRuns(out, patterns).length === 0) return out;
  onReplace?.([[0, out.length, SHRINK_MARKER.length]]);
  return SHRINK_MARKER;
}

// The fixed marker for the shape-based rule (ADR 0275).
const TOKEN_URL_MARKER = "[redacted:token]";
// One run from the host to the next space, quote, backtick, or angle bracket. Backslashes,
// commas, and escaped line breaks stay inside the run, so an escaped URL and URL joins stay in
// one linear scan.
const TOKEN_URL_RUN = /(?<![A-Za-z0-9.-])raw\.githubusercontent\.com(?![A-Za-z0-9.-])[^\s"'`<>]*/gi;
const TOKEN_URL_HOST = String.raw`(?<![A-Za-z0-9.-])raw\.githubusercontent\.com(?![A-Za-z0-9.-])`;
// One piece of a TOKEN_URL_RUN: the text from one host text to the next host text or the run end.
// A host text can also be a path or a query part.
const TOKEN_URL_PART = new RegExp(`${TOKEN_URL_HOST}(?:(?!${TOKEN_URL_HOST})[^\\s"'\`<>])*`, "gi");
// The token value follows one query separator in the run. A single backslash before u0026 matches
// the suffix of any escape depth without a repeated quantifier. The marker starts with [, which
// the value class excludes, so the rule is idempotent.
const TOKEN_PARAM = /(\?|&amp;|&|\\u0026)token=([^&#\s"'\\,;()[\]{}<>`]+)/g;
const TOKEN_HOST = "raw.githubusercontent.com";

/**
 * Token value spans to mask because a secret run hides a host text or a `token=` prefix.
 * A hidden host text masks every later token in the same unbroken run (ADR 0275, ADR 0377).
 */
function tokenValueSpansToMask(text, secretRuns, { shrink = false } = {}) {
  if (secretRuns.length === 0) return [];
  const spans = [];
  let ri = 0;
  let hostHidden = false;
  let partEnd = -1;
  for (const part of text.matchAll(TOKEN_URL_PART)) {
    const runStart = part.index;
    const hostEnd = runStart + TOKEN_HOST.length;
    while (ri < secretRuns.length && secretRuns[ri].end <= runStart) ri++;
    // A part that starts at the last part's end is in the same run, so a hidden host stays hidden.
    if (runStart !== partEnd) hostHidden = false;
    partEnd = runStart + part[0].length;
    for (let j = ri; j < secretRuns.length && secretRuns[j].start < hostEnd; j++) {
      if (secretRuns[j].end > runStart) {
        hostHidden = true;
        break;
      }
    }
    let k = ri;
    for (const param of part[0].matchAll(TOKEN_PARAM)) {
      const prefixStart = runStart + param.index;
      const prefixEnd = prefixStart + param[1].length + "token=".length;
      const valueStart = prefixEnd;
      const valueEnd = runStart + param.index + param[0].length;
      let affected = hostHidden;
      while (k < secretRuns.length && secretRuns[k].end <= prefixStart) k++;
      if (!affected) {
        for (let p = k; p < secretRuns.length && secretRuns[p].start < prefixEnd; p++) {
          if (secretRuns[p].end > prefixStart) {
            affected = true;
            break;
          }
        }
      }
      if (affected) {
        let covered = false;
        for (let c = k; c < secretRuns.length && secretRuns[c].start <= valueStart; c++) {
          if (secretRuns[c].start <= valueStart && secretRuns[c].end >= valueEnd) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          // With `shrink`, the span holds `token=`, so `[*]` is never longer than the text it replaces.
          const start = shrink ? prefixStart + param[1].length : valueStart;
          spans.push({ start, end: valueEnd, names: new Set(["token"]) });
        }
      }
    }
  }
  return spans;
}

/** Merges sorted runs, joining overlaps and combining names. */
function mergeSortedRuns(runs) {
  const merged = [];
  for (const hit of runs) {
    const last = merged.at(-1);
    if (last && hit.start < last.end) {
      last.end = Math.max(last.end, hit.end);
      for (const n of hit.names) last.names.add(n);
    } else {
      merged.push({ start: hit.start, end: hit.end, names: new Set(hit.names) });
    }
  }
  return merged;
}

function mergeRuns(runs, extra) {
  if (extra.length === 0) return runs;
  return mergeSortedRuns([...runs, ...extra].sort((a, b) => a.start - b.start));
}

/**
 * Replaces the value of a `token` query parameter in a `raw.githubusercontent.com` URL with
 * `[redacted:token]`, raw or JSON-escaped. The rest of the text stays. The scan consumes each
 * character once, so it is linear in the text length, and the rule is idempotent. It needs no
 * environment value (ADR 0275).
 * @param {string} text
 */
export function redactTokenUrls(text) {
  return text.replace(TOKEN_URL_RUN, (run) =>
    run.replace(TOKEN_PARAM, `$1token=${TOKEN_URL_MARKER}`),
  );
}

/**
 * Yields `[start, end]` of each value that `redactTokenUrls` replaces.
 * @param {string} text
 */
export function* tokenUrlValues(text) {
  for (const run of text.matchAll(TOKEN_URL_RUN)) {
    for (const param of run[0].matchAll(TOKEN_PARAM)) {
      const end = run.index + param.index + param[0].length;
      yield [end - param[2].length, end];
    }
  }
}

/**
 * The shared JSON.stringify replacer that masks every string value with `redactTokenUrls`.
 * @param {string} _key
 * @param {unknown} value
 */
export function redactJsonReplacer(_key, value) {
  return typeof value === "string" ? redactTokenUrls(value) : value;
}

// Control characters other than newline and tab never help a reviewer and can
// hide text in a terminal, so they are dropped.
export function stripControl(text) {
  return (
    text
      .replaceAll("\r\n", "\n")
      // oxlint-disable-next-line no-control-regex -- Drops control characters other than a newline and a tab.
      .replace(/[\u0000-\u0008\u000b-\u001f]/g, "")
  );
}

/**
 * Redaction runs before and after the cleanup, and the shape rule of ADR 0275 runs at the end.
 * A secret can hold a control character that the first pass must match. The cleanup can also join
 * the text around a removed character into a value, so a final pass catches both rules there.
 */
export function redactAndClean(text) {
  return redactTokenUrls(redactEnvSecrets(stripControl(redactEnvSecrets(text))));
}
