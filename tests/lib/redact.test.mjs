import { expect, test } from "vite-plus/test";
import {
  redactAndClean,
  redactEnvSecrets,
  redactJsonReplacer,
  redactTokenUrls,
} from "../../src/lib/redact.mjs";

// Usefulness: verifies a short value is never redacted. Redacting a short value that matches
// ordinary words destroys the tail (issue #420).
test("a short secret-named value is not redacted", () => {
  expect(redactEnvSecrets("a 1234 b", { MY_TOKEN: "1234" })).toBe("a 1234 b");
});

// Usefulness: verifies the secret name test ignores case. A Windows variable that the OS reports as
// `Github_Token` is then redacted like `GITHUB_TOKEN` (issue #431, ADR 0017).
test("a secret-named value is redacted whatever the case of the variable name", () => {
  expect(redactEnvSecrets("x synthetic-value-9a8b y", { My_Token: "synthetic-value-9a8b" })).toBe(
    "x [redacted:My_Token] y",
  );
});

// Usefulness: verifies the trade-off of ADR 0017. A secret-named value that is also a common word
// is still redacted. The marker names the variable, so a reader knows what the text masked.
test("a common-word secret-named value stays redacted and the marker names the variable", () => {
  const out = redactEnvSecrets("connect failed in production", { APP_AUTH_MODE: "production" });
  expect(out).toBe("connect failed in [redacted:APP_AUTH_MODE]");
});

// Usefulness: verifies a value with a quote and a backslash is also redacted in its JSON-escaped
// form (issue #431, ADR 0017). This holds because a serialized error object holds the escaped text
// and a decoder recovers the value from it.
test("a value with a quote and a backslash is redacted in its JSON-escaped form", () => {
  const value = 'synthetic"probe\\value-8f3a1c';
  const env = { SYNTH_PROBE_TOKEN: value };
  const escaped = JSON.stringify(value).slice(1, -1);
  expect(redactEnvSecrets(`raw ${value} json ${escaped}`, env)).toBe(
    "raw [redacted:SYNTH_PROBE_TOKEN] json [redacted:SYNTH_PROBE_TOKEN]",
  );
});

// Usefulness: verifies no fragment of a secret survives when one value is a prefix of another. A
// per-value replacement order leaves that case open (issue #521, ADR 0017).
test("a secret that is a prefix of another secret leaves no fragment", () => {
  const env = { A_TOKEN: "prefixvalue", B_TOKEN: "prefixvalue-TAILSUFFIX" };
  const out = redactEnvSecrets("x prefixvalue-TAILSUFFIX y", env);
  expect(out).not.toContain("TAILSUFFIX");
  expect(out).not.toContain("prefixvalue");
});

// Usefulness: verifies two secrets that cross without one holding the other leave no fragment (issue #521).
test("two crossing secret occurrences leave no fragment", () => {
  const env = { A_TOKEN: "aaaa-SHARED-1", B_TOKEN: "SHARED-1-zzzz9" };
  const out = redactEnvSecrets("x aaaa-SHARED-1-zzzz9 y", env);
  expect(out).not.toContain("SHARED");
  expect(out).not.toContain("zzzz9");
  expect(out).not.toContain("aaaa");
  expect(out.startsWith("x [redacted:")).toBe(true);
  expect(out.endsWith("] y")).toBe(true);
});

// Usefulness: verifies overlapping occurrences of one value are masked as one run (issue #521).
test("a self-overlapping secret occurrence leaves no fragment", () => {
  const out = redactEnvSecrets("x abcabcabcabc y", { SELF_TOKEN: "abcabcabc" });
  expect(out).toBe("x [redacted:SELF_TOKEN] y");
});

// Usefulness: verifies a value that starts with a quote is redacted in its escaped form, as the
// per-value replacement used before issue #521 also did. The raw match leaves the escape backslash,
// and no value stays (issue #521).
test("a value that starts with a quote leaves only the escape backslash", () => {
  const value = '"abcdefg';
  const escaped = JSON.stringify(value).slice(1, -1);
  const out = redactEnvSecrets(`x ${escaped} y`, { RAW_TOKEN: value });
  expect(out).toBe("x \\[redacted:RAW_TOKEN] y");
});

// Usefulness: verifies a marker never holds a secret value, even when a variable name does (issue #521, ADR 0017).
test("a marker does not hold a secret value that is part of its variable name", () => {
  const env = { LONG_SECRETVALUE_NAME_TOKEN: "synthetic-aaa-1", SHORT_TOKEN: "SECRETVALUE" };
  const out = redactEnvSecrets("a synthetic-aaa-1 b", env);
  expect(out).not.toContain("SECRETVALUE");
  expect(out).not.toContain("synthetic-aaa-1");
  expect(out).toContain("a [");
});

// Usefulness: verifies a long text with a long repetitive value finishes in bounded time (issue #521).
test("a long repetitive text with a long secret value redacts in bounded time", () => {
  const value = "a".repeat(64 * 1024);
  const text = "a".repeat(128 * 1024);
  const start = performance.now();
  const out = redactEnvSecrets(text, { BIG_TOKEN: value });
  expect(performance.now() - start).toBeLessThan(500);
  expect(out).toBe("[redacted:BIG_TOKEN]");
});

// Verbatim copy of `redactEnvSecrets` as it stood before issue #521,
// renamed only. Reference for the parity tests.
const MAIN_MIN_SECRET_LENGTH = 8;

const MAIN_SECRET_NAME = /token|secret|passw|key|credential|auth/i;

/**
 * Replaces every occurrence of the value of a secret-named environment variable with
 * `[redacted:NAME]`. It matches the raw form and the JSON-escaped form, because a serialized error
 * holds the escaped text and a decoder recovers the value from it. Exact-value match only: a
 * secret that the command derives, encodes, or reads from a file is not found.
 * @param {string} text
 * @param {NodeJS.ProcessEnv} env
 */
function redactEnvSecretsPerValue(text, env = process.env) {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (
      MAIN_SECRET_NAME.test(name) &&
      typeof value === "string" &&
      value.length >= MAIN_MIN_SECRET_LENGTH
    ) {
      const marker = `[redacted:${name}]`;
      out = out.split(value).join(marker);
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped !== value) {
        out = out.split(escaped).join(marker);
      }
    }
  }
  return out;
}

const formsOf = (env) =>
  Object.values(env).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);

// Usefulness: verifies the text after a marker cannot join the marker to rebuild the JSON-escaped
// form of a value (issue #521, ADR 0017). The variable name ends in the value's first character.
test("a marker and the text after it do not rebuild the escaped form of a value", () => {
  const value = 'x]"abcdefg';
  const env = { A_TOKENx: value };
  const out = redactEnvSecrets(`${value}\\"abcdefg`, env);
  for (const form of formsOf(env)) {
    expect(out).not.toContain(form);
  }
});

// Usefulness: verifies two adjacent markers cannot rebuild the raw value of another secret (issue #521).
test("adjacent markers do not rebuild the raw value of another secret", () => {
  const env = { A_TOKEN: "synthetic-aaa", C_KEY: "TOKEN][redacted:A_TOKEN" };
  const out = redactEnvSecrets("synthetic-aaasynthetic-aaa", env);
  for (const form of formsOf(env)) {
    expect(out).not.toContain(form);
  }
});

// Usefulness: verifies a single secret that overlaps nothing gives the output of the pass-based
// redaction. The cases are the start, the end, a repeat, marker-like text, and brackets (issue
// #521).
test.each([
  ["start", "synthetic-aaa tail"],
  ["end", "head synthetic-aaa"],
  ["alone", "synthetic-aaa"],
  ["adjacent repeats", "synthetic-aaasynthetic-aaa"],
  ["marker-like text before", "[redacted:A_TOKEN synthetic-aaa"],
  ["marker-like text after", "synthetic-aaa[redacted:A_TOKEN]"],
  ["bracket text", "]synthetic-aaa["],
  ["no match", "nothing here"],
])("a single non-overlapping secret keeps the pass-based output: %s", (_label, text) => {
  const env = { A_TOKEN: "synthetic-aaa", B_TOKEN: "other-unused-1" };
  expect(redactEnvSecrets(text, env)).toBe(redactEnvSecretsPerValue(text, env));
});

// Usefulness: same parity for a value with brackets and for a value with a quote and a backslash (issue #521).
test.each([
  ["brackets", "pa]ss[word1", "x pa]ss[word1 y"],
  ["quote and backslash", 'q"b\\vvvvv', 'x q"b\\vvvvv y and q\\"b\\\\vvvvv z'],
])("a single secret with %s keeps the pass-based output", (_label, value, text) => {
  const env = { A_TOKEN: value };
  expect(redactEnvSecrets(text, env)).toBe(redactEnvSecretsPerValue(text, env));
});

// Usefulness: verifies a second redaction of an output is a no-op. A later redaction, such as a log
// line cut or a caller cleanup, never grows a bounded text (issue #521).
test.each([
  [{ A_TOKENx: 'x]"abcdefg' }, 'x]"abcdefg\\"abcdefg'],
  [{ A_TOKEN: "synthetic-aaa", C_KEY: "TOKEN][redacted:A_TOKEN" }, "synthetic-aaasynthetic-aaa"],
  [{ A_TOKEN: "abcabcabc", B_KEY: "abcabcabcXYZW" }, "q abcabcabcXYZW abcabcabcabc"],
  [{ LONG_SECRETVALUE_TOKEN: "synthetic-aaa-1", SHORT_KEY: "SECRETVALUE" }, "a synthetic-aaa-1 b"],
])("a second redaction of the output changes nothing: %j", (env, text) => {
  const once = redactEnvSecrets(text, env);
  expect(redactEnvSecrets(once, env)).toBe(once);
});

// Usefulness: verifies the redaction ends and leaves no value when every character that a marker
// can use appears in some value (issue #521).
test("the redaction ends when every candidate marker character is part of a value", () => {
  let every = "";
  for (let code = 0; code < 0x10000; code++) every += String.fromCharCode(code);
  const env = { A_TOKENx: 'x]"abcdefg', ALL_CHARS_KEY: every };
  const out = redactEnvSecrets('x]"abcdefg\\"abcdefg', env);
  for (const form of formsOf(env)) {
    expect(out).not.toContain(form);
  }
});

// Usefulness: verifies a marker never shows a variable name that holds a value. No fragment of the
// escaped form stays after the marker (issue #521).
test("a boundary hit between a marker and the text after it leaves no fragment", () => {
  const out = redactEnvSecrets('x]"abcdefg\\"abcdefg', { A_TOKENx: 'x]"abcdefg' });
  expect(out).not.toContain("abcdefg");
});

// Usefulness: verifies the redaction of an adversarial cascade stays near-linear (issue #521). Each
// round of a naive rescan removes one layer of this text. A naive rescan over many rounds therefore
// costs a quadratic scan.
test("an adversarial cascade input redacts in bounded time and leaves no value", () => {
  const value = "ab[*]cdef";
  const env = { "X_ab[*]cdef_KEY": value };
  const layers = 20_000;
  const text = `${"ab".repeat(layers)}[*]${"cdef".repeat(layers)}`;
  const start = performance.now();
  const out = redactEnvSecrets(text, env);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(out).not.toContain(value);
  expect(redactEnvSecrets(out, env)).toBe(out);
});

// Usefulness: verifies the repeated cut redaction of a log line never grows the line past the
// bound. The bound is 300 characters plus the cut marker (issue #521).
test("a redaction after the log cut keeps the line within the bound", () => {
  const env = { AGENT_TEST_SECRET: "abcdefgh..." };
  const cut = `${"x".repeat(292)}abcdefgh${"y".repeat(20)}`.slice(0, 300) + "...";
  const out = redactEnvSecrets(cut, env, { shrink: true });
  expect(out.length).toBeLessThanOrEqual(cut.length);
  expect(out).not.toContain("abcdefgh...");
});

// Usefulness: verifies a single secret that overlaps nothing gives the output of the per-value
// replacement used before issue #521 over a systematic set of boundary inputs. The one exception of
// ADR 0017 stays the only difference (issue #521).
test("a single secret matches the per-value replacement over systematic boundary inputs", () => {
  const values = [
    "abcdefgh",
    "abcdefgh]",
    "[abcdefgh",
    "abcd:efgh",
    'a"bcdefgh',
    "a\\bcdefgh",
    '"abcdefgh',
    "\\abcdefgh",
    "abcdefgh\\",
    'abcdefgh"',
    'x]"abcdefg',
    "ab[cd]efgh",
  ];
  const names = ["A_TOKEN", "A_TOKENx", "xA_TOKEN", "A_TOKENh", "A_KEY]", "A_TOKEN:"];
  let compared = 0;
  for (const value of values) {
    const escaped = JSON.stringify(value).slice(1, -1);
    for (const name of names) {
      const env = { [name]: value };
      const marker = `[redacted:${name}]`;
      const pieces = [
        "",
        " ",
        "[",
        "]",
        ":",
        "x",
        marker,
        "[redacted:",
        value,
        escaped,
        `\\"abcdefg`,
      ];
      for (const left of pieces) {
        for (const right of pieces) {
          for (const form of [value, escaped]) {
            const text = `${left}${form}${right}`;
            const expected = redactEnvSecretsPerValue(text, env);
            if ([value, escaped].some((f) => expected.includes(f))) continue;
            // An escaped form that holds the raw form always holds a raw hit, so it adds no span.
            const spanForms = escaped.includes(value) ? [value] : [value, escaped];
            if (hasOverlappingOccurrences(text, spanForms)) continue;
            compared++;
            expect(redactEnvSecrets(text, env), JSON.stringify({ name, value, text })).toBe(
              expected,
            );
          }
        }
      }
    }
  }
  expect(compared).toBeGreaterThan(1000);
});

function hasOverlappingOccurrences(text, forms) {
  const spans = [];
  for (const form of new Set(forms)) {
    for (let i = text.indexOf(form); i >= 0; i = text.indexOf(form, i + 1)) {
      spans.push([i, i + form.length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans.some((span, i) => i > 0 && span[0] < spans[i - 1][1]);
}

// Usefulness: verifies the stated exceptions of ADR 0017. Where the per-value replacement used before
// issue #521 leaves a complete value rebuilt across a marker boundary or a fragment of a self-overlapping
// occurrence, the current redaction leaves none (issue #521).
test("a value rebuilt across a marker boundary and a self-overlapping occurrence leave no value fragment", () => {
  const rebuilt = { A_TOKENx: "x]abcdefg" };
  const boundary = "x]abcdefgabcdefg";
  expect(redactEnvSecretsPerValue(boundary, rebuilt)).toContain("x]abcdefg");
  expect(redactEnvSecrets(boundary, rebuilt)).not.toContain("x]abcdefg");

  const selfOverlap = { SELF_TOKEN: "abcabcabc" };
  expect(redactEnvSecretsPerValue("abcabcabcabc", selfOverlap)).toContain("abc");
  expect(redactEnvSecrets("abcabcabcabc", selfOverlap)).toBe("[redacted:SELF_TOKEN]");
});

// Usefulness: pins the third difference from the per-value replacement used before issue #521 in
// ADR 0017. Overlapping occurrences that the per-value replacement masks fully give one marker for
// the merged run, not one for each match (issue #521).
test("a tiled self-overlapping value gives one marker where the per-value replacement gives two", () => {
  const env = { S_TOKEN: "abcabcabc" };
  const text = "abcabcabcabcabcabc";
  expect(redactEnvSecretsPerValue(text, env)).toBe("[redacted:S_TOKEN][redacted:S_TOKEN]");
  const out = redactEnvSecrets(text, env);
  expect(out).toBe("[redacted:S_TOKEN]");
  expect(out).not.toContain("abc");
});

// Usefulness: verifies two variables with one value give the output of the per-value replacement
// used before issue #521. The first variable in the environment owns the marker, and no value stays
// (issue #521).
test("two variables with the same value match the per-value replacement", () => {
  const env = { A_TOKEN: "synthetic-aaa", B_KEY: "synthetic-aaa" };
  const text = "x synthetic-aaa y";
  expect(redactEnvSecretsPerValue(text, env)).toBe("x [redacted:A_TOKEN] y");
  expect(redactEnvSecrets(text, env)).toBe("x [redacted:A_TOKEN] y");
});

// Usefulness: verifies the setup and the marker choice stay near-linear in the number of unique
// values (issue #521). Many secret-named variables then do not slow every redaction. The check
// compares the CPU time of one run with 40,000 values with that of 16 runs with 2,500 values on a
// short text. The size ratio is 16, so the work is equal when growth is linear: the CPU ratio is
// about 1. Quadratic growth gives about 16. The bound of 4 sits between them. The check counts CPU
// time, not wall time: parallel load (2 concurrent suites) lengthens the wall time of the long run
// more than that of the short run and moved a wall-time ratio of 16 to 91 (issue #927). A round
// that still reads over the bound repeats up to 5 times, and the lowest ratio counts.
test("the redaction time grows near-linearly with the number of unique values", () => {
  const text = "a short text with value-7-synthetic-secret and no other value";
  const envOf = (count) => {
    const env = {};
    for (let i = 0; i < count; i++) {
      env[`VAR_${i}_TOKEN`] = `value-${i}-synthetic-secret`;
    }
    return env;
  };
  const cpuMsOf = (runs, env) => {
    const before = process.cpuUsage();
    for (let i = 0; i < runs; i++) {
      redactEnvSecrets(text, env);
    }
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1000;
  };
  const smallEnv = envOf(2500);
  const largeEnv = envOf(40_000);
  expect(redactEnvSecrets(text, largeEnv)).toBe(
    "a short text with [redacted:VAR_7_TOKEN] and no other value",
  );
  cpuMsOf(2, envOf(1000));
  let lowest = Infinity;
  for (let round = 0; round < 5 && lowest >= 4; round++) {
    lowest = Math.min(lowest, cpuMsOf(1, largeEnv) / cpuMsOf(16, smallEnv));
  }
  expect(lowest).toBeLessThan(4);
});

// Usefulness: pins the fourth difference from the per-value replacement used before issue #521 in
// ADR 0017: a variable whose name holds the value of another variable. The per-value replacement
// nests a marker in the marker, the current redaction prints `[*]`, and no value stays in either
// output (issue #521).
test("a variable name that holds another value gives [*] where the per-value replacement nests a marker", () => {
  const env = { LONG_SECRETVALUE_TOKEN: "synthetic-aaa-1", SHORT_KEY: "SECRETVALUE" };
  const text = "a synthetic-aaa-1 b";
  const perValue = redactEnvSecretsPerValue(text, env);
  expect(perValue).toBe("a [redacted:LONG_[redacted:SHORT_KEY]_TOKEN] b");
  const out = redactEnvSecrets(text, env);
  expect(out).toBe("a [*] b");
  for (const form of formsOf(env)) {
    expect(perValue).not.toContain(form);
    expect(out).not.toContain(form);
  }
});

// Usefulness: pins one more example of the difference that ADR 0017 states: the value of one variable
// occurs in the marker of another. The per-value replacement nests a marker in the marker, the
// current redaction prints `[*]`, and no value stays in either output (issue #521).
test("a value that occurs in the marker of another variable gives [*] where the per-value replacement nests a marker", () => {
  const env = { A_TOKEN: "synthetic-aaa", B_KEY: "redacted:A" };
  const perValue = redactEnvSecretsPerValue("synthetic-aaa", env);
  expect(perValue).toBe("[[redacted:B_KEY]_TOKEN]");
  const out = redactEnvSecrets("synthetic-aaa", env);
  expect(out).toBe("[*]");
  for (const form of formsOf(env)) {
    expect(perValue).not.toContain(form);
    expect(out).not.toContain(form);
  }
});

const backslashes = (count) => "\\".repeat(count);

// Usefulness: verifies the shape rule redacts the token value of a raw.githubusercontent.com URL
// and leaves the rest of the URL unchanged (issue #2403, ADR 0275).
test("redactTokenUrls redacts a token query value in a raw.githubusercontent.com URL", () => {
  const url =
    "https://raw.githubusercontent.com/owner/repo/ref/path/file.txt?token=SYNTHETICTOKEN123";
  expect(redactTokenUrls(url)).toBe(
    "https://raw.githubusercontent.com/owner/repo/ref/path/file.txt?token=[redacted:token]",
  );
});

// Usefulness: verifies the host match ignores letter case and token can be the first or a later
// query parameter (issue #2403, ADR 0275).
test("redactTokenUrls matches the host in any case and a later token parameter", () => {
  expect(
    redactTokenUrls(
      "see HTTPS://RAW.GITHUBUSERCONTENT.COM/owner/repo/ref/file?ref=main&token=SYNTHETICTOKEN123&x=1",
    ),
  ).toBe(
    "see HTTPS://RAW.GITHUBUSERCONTENT.COM/owner/repo/ref/file?ref=main&token=[redacted:token]&x=1",
  );
});

// Usefulness: verifies a report that quotes contents JSON with doubled or quadruple backslash
// escapes is still redacted (issue #2403, ADR 0275).
test.each([2, 4])("redactTokenUrls redacts an escape depth of %i backslashes", (depth) => {
  const b = backslashes(depth);
  const url = `https:${b}/${b}/raw.githubusercontent.com${b}/owner${b}/repo?token=SYNTHETICTOKEN123&x=1`;
  const expected = `https:${b}/${b}/raw.githubusercontent.com${b}/owner${b}/repo?token=[redacted:token]&x=1`;
  expect(redactTokenUrls(url)).toBe(expected);
});

// Usefulness: verifies a comma-separated list of two download URLs redacts both tokens
// (issue #2403, ADR 0275).
test("redactTokenUrls redacts both URLs in a comma list", () => {
  const first = "https://raw.githubusercontent.com/a?token=SYNTHETICTOKEN123";
  const second = "https://raw.githubusercontent.com/b?token=SYNTHETICTOKEN123";
  expect(redactTokenUrls(`${first},${second}`)).toBe(
    "https://raw.githubusercontent.com/a?token=[redacted:token],https://raw.githubusercontent.com/b?token=[redacted:token]",
  );
});

// Usefulness: verifies a later token parameter after a raw or Unicode-escaped ampersand is
// redacted (issue #2403, ADR 0275).
test("redactTokenUrls redacts a token parameter after an ampersand escape", () => {
  expect(
    redactTokenUrls(
      "https://raw.githubusercontent.com/a?ref=main\\u0026token=SYNTHETICTOKEN123&x=1",
    ),
  ).toBe("https://raw.githubusercontent.com/a?ref=main\\u0026token=[redacted:token]&x=1");
});

// Usefulness: verifies every URL after a raw.githubusercontent.com URL in one unbroken run is
// masked, including a JSON-escaped line break join, and a URL outside the run stays unchanged
// (issue #2403, ADR 0275).
test("redactTokenUrls masks a token after a JSON-escaped line break join in one run", () => {
  const first = "https://raw.githubusercontent.com/a?token=SYNTHETICTOKEN123";
  const second = "https://raw.githubusercontent.com/b?token=SYNTHETICTOKEN123";
  const joined = `${first}\\n${second}`;
  expect(redactTokenUrls(joined)).toBe(
    "https://raw.githubusercontent.com/a?token=[redacted:token]\\nhttps://raw.githubusercontent.com/b?token=[redacted:token]",
  );
  const outside = `${first} https://example.com/b?token=SYNTHETICTOKEN123`;
  expect(redactTokenUrls(outside)).toBe(
    "https://raw.githubusercontent.com/a?token=[redacted:token] https://example.com/b?token=SYNTHETICTOKEN123",
  );
});

// Usefulness: verifies every URL in one text is redacted, raw and JSON-escaped, and the rule is
// idempotent (issue #2403, ADR 0275).
test("redactTokenUrls redacts multiple raw and JSON-escaped URLs and is idempotent", () => {
  const raw = "https://raw.githubusercontent.com/a/b?token=FIRST123&x=1";
  const escaped = `https:${backslashes(1)}/${backslashes(1)}/raw.githubusercontent.com${backslashes(1)}/c${backslashes(1)}/d?token=SECOND456&y=2`;
  const once = redactTokenUrls(`a ${raw} b ${escaped} c`);
  expect(once).toBe(
    `a https://raw.githubusercontent.com/a/b?token=[redacted:token]&x=1 b https:${backslashes(1)}/${backslashes(1)}/raw.githubusercontent.com${backslashes(1)}/c${backslashes(1)}/d?token=[redacted:token]&y=2 c`,
  );
  expect(redactTokenUrls(once)).toBe(once);
  const comma = `${raw},${raw}`;
  const commaOnce = redactTokenUrls(comma);
  expect(redactTokenUrls(commaOnce)).toBe(commaOnce);
  expect(commaOnce).not.toContain("FIRST123");
});

// Usefulness: verifies the value ends at each stated delimiter and the delimiter stays
// (issue #2403, ADR 0275).
test("redactTokenUrls ends the value at a URL delimiter", () => {
  for (const [text, expected] of [
    [
      "https://raw.githubusercontent.com/a?token=SECRET123&x=1",
      "https://raw.githubusercontent.com/a?token=[redacted:token]&x=1",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123#frag",
      "https://raw.githubusercontent.com/a?token=[redacted:token]#frag",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123 tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token] tail",
    ],
    [
      'https://raw.githubusercontent.com/a?token=SECRET123"tail',
      'https://raw.githubusercontent.com/a?token=[redacted:token]"tail',
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123\\tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token]\\tail",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123>tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token]>tail",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123,tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token],tail",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123;tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token];tail",
    ],
    [
      "https://raw.githubusercontent.com/a?token=SECRET123]tail",
      "https://raw.githubusercontent.com/a?token=[redacted:token]]tail",
    ],
  ]) {
    expect(redactTokenUrls(text)).toBe(expected);
  }
});

// Usefulness: verifies unrelated text stays unchanged (issue #2403, ADR 0275).
test("redactTokenUrls leaves other URLs and token text outside a URL unchanged", () => {
  for (const text of [
    "https://raw.githubusercontent.com/owner/repo/ref/file?ref=main",
    "https://example.com/owner/repo/ref/file?token=SYNTHETICTOKEN123",
    "token=SYNTHETICTOKEN123 outside a URL",
  ]) {
    expect(redactTokenUrls(text)).toBe(text);
  }
});

// Usefulness: verifies the shared JSON.stringify replacer masks strings and keeps an own __proto__
// key without copying the object (issue #2403, ADR 0275).
test("redactJsonReplacer masks string values and keeps an own __proto__ key", () => {
  const value = JSON.parse(
    '{"__proto__":"keep","url":"https://raw.githubusercontent.com/a?token=SYNTHETICTOKEN123"}',
  );
  const out = JSON.parse(JSON.stringify(value, redactJsonReplacer));
  expect(Object.hasOwn(out, "__proto__")).toBe(true);
  expect(out.url).toBe("https://raw.githubusercontent.com/a?token=[redacted:token]");
});

// Usefulness: verifies many token-only URLs run in bounded time with a wide host-independent bound
// (issue #2403, ADR 0275).
test("redactTokenUrls scans many token-only URLs in bounded time", () => {
  const url = "https://raw.githubusercontent.com/a?token=SYNTHETICTOKEN123";
  const text = Array.from({ length: 8_000 }, () => url).join(" ");
  const start = performance.now();
  const out = redactTokenUrls(text);
  expect(performance.now() - start).toBeLessThan(15_000);
  expect(out).not.toContain("SYNTHETICTOKEN123");
});

const PLACEHOLDER = "synthetic-value-9a8b";
const redactOne = (name) => redactEnvSecrets(`a ${PLACEHOLDER} b`, { [name]: PLACEHOLDER });

// Usefulness: verifies PAT as a whole name segment is secret at each position, in any case, with any
// non-alphanumeric separator (issue #2583, ADR 0327).
test.each([
  "PAT",
  "pat",
  "PAT_GITHUB",
  "GITHUB_PAT_VALUE",
  "GITHUB_MCP_PAT",
  "azure_devops_ext_pat",
  "Gh_Pat",
  "GITHUB-PAT",
  "github.pat.value",
  "GITHUB\u00bdPAT",
])("a value named with a PAT segment is redacted: %s", (name) => {
  expect(redactOne(name)).toBe(`a [redacted:${name}] b`);
});

// Usefulness: verifies each other added segment name is secret. The names share no substring with
// the older words (issue #2583, ADR 0327).
test.each([
  "DB_PASS",
  "GPG_PASSPHRASE",
  "db_pw",
  "REGISTRY_CREDS",
  "CI_JWT",
  "HTTP_BEARER",
  "Session_Cookie",
  "SENTRY_DSN",
  "AZURE_CONNECTION_STRING",
  "CONNECTION_STRING_MAIN",
])("a value named with an added secret segment is redacted: %s", (name) => {
  expect(redactOne(name)).toBe(`a [redacted:${name}] b`);
});

// Usefulness: verifies path, identifier, and partial-segment names are not secret, so their values
// stay in the text (issue #2583, ADR 0327).
test.each([
  "PATH",
  "Path",
  "PATHEXT",
  "NODE_PATH",
  "PWD",
  "OLDPWD",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "XDG_SESSION_ID",
  "DESKTOP_SESSION",
  "SAS_HOME",
  "DATABASE_URL",
  "COMPAT_MODE",
  "PATTERN",
  "BYPASS_MODE",
  "PAT2",
  "2PAT",
  "PWR_MODE",
  "COOKIEJAR",
  "DSNAME",
])("a value named without a secret word or segment stays: %s", (name) => {
  expect(redactOne(name)).toBe(`a ${PLACEHOLDER} b`);
});

// Usefulness: verifies the words that no other test places inside a longer segment still match as
// substrings (issue #2583, ADR 0017).
test.each(["MYPASSWORDS", "MONKEYS", "XCREDENTIALSX", "XOAUTHX"])(
  "a secret word inside a longer segment is redacted: %s",
  (name) => {
    expect(redactOne(name)).toBe(`a [redacted:${name}] b`);
  },
);

const TRIMMED = "synthetic-2662-value";

// ADR 0361, issue #2662: a secret that ends in a line break is masked in trimmed text. No other redactor test varies the end.
test.each([
  ["a line feed", `${TRIMMED}\n`],
  ["a carriage return and line feed", `${TRIMMED}\r\n`],
  ["several line breaks", `${TRIMMED}\r\n\n\n`],
  ["spaces before the line break", `${TRIMMED}  \t\n`],
  ["leading spaces", `  ${TRIMMED}\n`],
])("a secret value that ends in %s is masked in trimmed text", (_name, value) => {
  const env = { SYNTH_TOKEN: value };
  const out = redactEnvSecrets(`fatal: ${TRIMMED}`, env);
  expect(out.includes(TRIMMED)).toBe(false);
  expect(out === "fatal: [redacted:SYNTH_TOKEN]").toBe(true);
  expect(redactEnvSecrets(out, env) === out).toBe(true);
});

// ADR 0361: a complete value keeps its present marker. No other test escapes a complete value with a break.
test("a complete value that ends in a line break keeps one marker", () => {
  const env = { SYNTH_TOKEN: `${TRIMMED}\n` };
  const escaped = JSON.stringify(`${TRIMMED}\n`).slice(1, -1);
  const out = redactEnvSecrets(`a ${TRIMMED}\n b ${escaped} c`, env);
  expect(out === "a [redacted:SYNTH_TOKEN] b [redacted:SYNTH_TOKEN] c").toBe(true);
});

// ADR 0361: the escaped trimmed text is masked. Not redundant: the raw trimmed form misses it.
test("the escaped form of a trimmed secret value is masked", () => {
  const value = 'synthetic"2662\\probe-value';
  const escaped = JSON.stringify(value).slice(1, -1);
  const out = redactEnvSecrets(`json ${escaped}`, { SYNTH_TOKEN: `${value}\n` });
  expect(out.includes(escaped)).toBe(false);
  expect(out === "json [redacted:SYNTH_TOKEN]").toBe(true);
});

// ADR 0361: the minimum applies to the trimmed text. No other test trims below 8 characters.
test("a trimmed secret value below the minimum length is not masked alone", () => {
  const env = { SYNTH_TOKEN: "short12\n" };
  expect(redactEnvSecrets("x short12 y", env) === "x short12 y").toBe(true);
  expect(redactEnvSecrets("x short12\n y", env) === "x [redacted:SYNTH_TOKEN] y").toBe(true);
  const eight = redactEnvSecrets("x eight888 y", { SYNTH_TOKEN: "eight888\n" });
  expect(eight === "x [redacted:SYNTH_TOKEN] y").toBe(true);
});

// ADR 0361: a trimmed form takes no marker from another variable. No other test gives two variables one text.
test.each([
  [
    "the trimmed text is its own value",
    { A_TOKEN: `${TRIMMED}\n`, B_TOKEN: TRIMMED },
    TRIMMED,
    "[redacted:B_TOKEN]",
  ],
  [
    "both values hold a complete value",
    { A_TOKEN: `${TRIMMED}\n`, B_TOKEN: TRIMMED },
    `${TRIMMED}\n`,
    "[redacted:A_TOKEN][redacted:B_TOKEN]",
  ],
  [
    "the trimmed text lies inside its value",
    { A_TOKEN: `${TRIMMED}\n`, B_TOKEN: `head-${TRIMMED}-tail` },
    `head-${TRIMMED}-tail`,
    "[redacted:B_TOKEN]",
  ],
  [
    "both values trim to one text",
    { A_TOKEN: `  ${TRIMMED}\n`, B_TOKEN: `${TRIMMED}\n` },
    `${TRIMMED}\n`,
    "[redacted:B_TOKEN]",
  ],
  [
    "a later value trims to the same text",
    { A_TOKEN: `${TRIMMED}\n`, B_TOKEN: `  ${TRIMMED}\n` },
    TRIMMED,
    "[redacted:A_TOKEN]",
  ],
])("another variable keeps its marker when %s", (_name, env, text, expected) => {
  expect(redactEnvSecrets(`x ${text} y`, env) === `x ${expected} y`).toBe(true);
});

// ADR 0361: a match of a form inside a marker is ignored. No other test trims to the marker word.
test("a trimmed secret value that a marker holds leaves the markers unchanged", () => {
  const env = { A_TOKEN: "redacted\n", B_TOKEN: TRIMMED };
  const out = redactEnvSecrets(`x ${TRIMMED} y`, env);
  expect(out === "x [redacted:B_TOKEN] y").toBe(true);
  expect(redactEnvSecrets(out, env) === out).toBe(true);
});

// ADR 0361: a value with no final break gains no form. No other test trims such a value.
test("a value with no final line break is not trimmed", () => {
  const env = { SYNTH_TOKEN: `  ${TRIMMED}  ` };
  expect(redactEnvSecrets(`x ${TRIMMED} y`, env) === `x ${TRIMMED} y`).toBe(true);
});

const MARKED = {
  APP_AUTH_MODE: "production\n",
  service_production_token: "synthetic-other-value",
};

// ADR 0361: a marker that holds a trimmed value does not hide that value elsewhere. No other test crosses them.
test.each([
  ["ordinary text", "a production b", "a [redacted:APP_AUTH_MODE] b"],
  [
    "the marker of the other variable",
    "a [redacted:service_production_token] b",
    "a [redacted:service_production_token] b",
  ],
  [
    "both in one text",
    "[redacted:service_production_token] production synthetic-other-value",
    "[redacted:service_production_token] [redacted:APP_AUTH_MODE] [redacted:service_production_token]",
  ],
])("a trimmed secret value and a marker that holds it: %s", (_name, input, expected) => {
  const out = redactEnvSecrets(input, MARKED);
  expect(out === expected).toBe(true);
  expect(redactEnvSecrets(out, MARKED) === out).toBe(true);
});

const HOST_2690 = "raw.githubusercontent.com";
const TOKEN_2690 = "SYNTHETIC_TOKEN_2690_VALUE";
const BASE_2690 = `https://${HOST_2690}/o/r/f`;

// Usefulness: proves host-hidden token values are masked across the listed forms (#2690, ADR 0377).
// Not redundant: each row changes the way the secret hides the host or token prefix.
test.each([
  ["a secret equal to the host", HOST_2690, `${BASE_2690}?token=${TOKEN_2690}&x=1`],
  [
    "a secret that is part of the host",
    "githubusercontent.com",
    `${BASE_2690}?token=${TOKEN_2690}&x=1`,
  ],
  [
    "a secret up to the token separator",
    `${BASE_2690}?token=`,
    `${BASE_2690}?token=${TOKEN_2690}&x=1`,
  ],
  [
    "a secret into the token value",
    `${BASE_2690}?token=SYNTHETIC_TOKEN`,
    `${BASE_2690}?token=SYNTHETIC_TOKEN_2690_VALUE&x=1`,
  ],
  [
    "a JSON-escaped token URL",
    HOST_2690,
    `https://${HOST_2690}/o/r/f?a=1\\u0026token=${TOKEN_2690}\\u0026x=1`,
  ],
  [
    "a host secret ending in a line break",
    `${HOST_2690}\n`,
    `${BASE_2690}?token=${TOKEN_2690}&x=1`,
  ],
])("masks a host-hidden token when the secret is %s", (_name, secret, input) => {
  const out = redactEnvSecrets(input, { SYNTH_SECRET: secret });
  expect(out.includes(TOKEN_2690)).toBe(false);
  expect(out.includes(secret.replace(/[\r\n]+$/g, ""))).toBe(false);
});

// Usefulness: shrink must not lengthen a host-hidden short token URL (#2690, ADR 0377).
// Not redundant: other shrink rows do not cover a short token value.
test("shrink keeps a short host-hidden token URL from growing", () => {
  const env = { A_SECRET: "raw.githubusercontent.com" };
  const text = "https://raw.githubusercontent.com/f?" + Array(12).fill("token=x").join("&");
  const out = redactEnvSecrets(text, env, { shrink: true });
  expect(out.length <= text.length).toBe(true);
  expect(out.includes("token=x")).toBe(false);
});

// Usefulness: the added [redacted:token] marker must be protected as a marker (#2690, ADR 0361).
// Not redundant: other rows do not place a secret value inside [redacted:token].
test("a token marker created by host hiding is not remasked by a later value", () => {
  const env = { A_SECRET: "raw.githubusercontent.com", B_SECRET: "redacted:token\n" };
  const text = "https://raw.githubusercontent.com/f?token=abc";
  const out = redactEnvSecrets(text, env);
  expect(out === "https://[redacted:A_SECRET]/f?token=[redacted:token]").toBe(true);
  expect(redactEnvSecrets(out, env) === out).toBe(true);
});

// Usefulness: a secret covering the whole token URL keeps the origin/main result (#2690).
// Not redundant: proves the covered-span check when host and token are both hidden.
test("a secret covering the whole token URL keeps the origin/main result", () => {
  const value = "https://raw.githubusercontent.com/o/r/f?token=SYNTHETIC_TOKEN_2690_VALUE";
  const out = redactEnvSecrets(`a ${value} b`, { SYNTH_SECRET: value });
  expect(out === "a [redacted:SYNTH_SECRET] b").toBe(true);
});

// Usefulness: a secret that hides only token= prefix masks the token with a visible host (#2690).
// Not redundant: other rows hide the host; this hides only the prefix.
test("masks a token when the secret hides only the token= prefix", () => {
  const env = { SYNTH_SECRET: "/o/r/f?token=" };
  const input = "https://raw.githubusercontent.com/o/r/f?token=SYNTHETIC_TOKEN_2690_VALUE&x=1";
  const out = redactEnvSecrets(input, env);
  expect(
    out === "https://raw.githubusercontent.com[redacted:SYNTH_SECRET][redacted:token]&x=1",
  ).toBe(true);
});

// Usefulness: span marker keeps holdsForm, so a colliding secret form yields [*] (#2690).
// Not redundant: other rows never create a secret value inside [redacted:token].
test("a host-hidden token span uses holdsForm for its marker", () => {
  const env = { SYNTH_SECRET: "raw.githubusercontent.com", OTHER_SECRET: "redacted:token" };
  const input = "https://raw.githubusercontent.com/o/r/f?token=SYNTHETIC_TOKEN_2690_VALUE&x=1";
  const out = redactEnvSecrets(input, env);
  expect(out === "https://[redacted:SYNTH_SECRET]/o/r/f?token=[*]&x=1").toBe(true);
});

// Usefulness: one host-hidden secret must mask every token param in the same URL run (#2690).
// Not redundant: single-param rows do not prove the all-params rule.
test("a host-hiding secret masks every token parameter in the URL run", () => {
  const env = { SYNTH_SECRET: HOST_2690 };
  const input = `${BASE_2690}?a=1&token=${TOKEN_2690}&token=SYNTHETIC_TOKEN_2690_SECOND`;
  const out = redactEnvSecrets(input, env);
  expect(out.includes(TOKEN_2690)).toBe(false);
  expect(out.includes("SYNTHETIC_TOKEN_2690_SECOND")).toBe(false);
});

// Usefulness: shrink mode must keep the token masked and not grow the text (#2690, ADR 0377).
// Not redundant: non-shrink rows do not assert the shrink contract.
test("shrink mode masks a host-hidden token and stays short", () => {
  const env = { SYNTH_SECRET: HOST_2690 };
  const input = `${BASE_2690}?token=${TOKEN_2690}&x=1`;
  const out = redactEnvSecrets(input, env, { shrink: true });
  expect(out.includes(TOKEN_2690)).toBe(false);
  expect(out.length <= input.length).toBe(true);
});

// Usefulness: host-hidden masking must be idempotent (#2690).
// Not redundant: other rows do not call redact twice.
test("a host-hidden token redaction is idempotent", () => {
  const env = { SYNTH_SECRET: HOST_2690 };
  const input = `${BASE_2690}?token=${TOKEN_2690}&x=1`;
  const once = redactEnvSecrets(input, env);
  expect(redactEnvSecrets(once, env) === once).toBe(true);
});

// Usefulness: redactAndClean must mask a host-hidden token through the full boundary (#2690).
// Not redundant: redactEnvSecrets-only rows do not cover redactAndClean ordering.
test("redactAndClean masks a token when the host is a secret value", () => {
  const prev = process.env.SYNTH_SECRET_2690;
  process.env.SYNTH_SECRET_2690 = HOST_2690;
  try {
    const out = redactAndClean(`${BASE_2690}?token=${TOKEN_2690}&x=1`);
    expect(out.includes(TOKEN_2690)).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.SYNTH_SECRET_2690;
    else process.env.SYNTH_SECRET_2690 = prev;
  }
});

// Usefulness: redactEnvSecrets must hide the token before redactJsonReplacer runs (#2690).
// Not redundant: redactAndClean row does not cover the JSON replacer caller path.
test("redactEnvSecrets then redactJsonReplacer masks a host-hidden token", () => {
  const env = { SYNTH_SECRET: HOST_2690 };
  const input = `${BASE_2690}?token=${TOKEN_2690}&x=1`;
  const first = redactEnvSecrets(input, env);
  const second = JSON.parse(JSON.stringify({ u: first }, redactJsonReplacer)).u;
  expect(second.includes(TOKEN_2690)).toBe(false);
});

// Usefulness: a secret in the path of a token URL keeps the origin/main byte result (#2690).
// Not redundant: the hidden-part rows do not prove the no-hidden-part byte identity.
test("a secret in the path of a token URL keeps the origin/main result", () => {
  const env = { SYNTH_SECRET: "SYNTH_PATH_2690" };
  const input = `https://raw.githubusercontent.com/${env.SYNTH_SECRET}/f?token=${TOKEN_2690}&x=1`;
  const out = redactEnvSecrets(input, env);
  expect(
    out ===
      "https://raw.githubusercontent.com/[redacted:SYNTH_SECRET]/f?token=SYNTHETIC_TOKEN_2690_VALUE&x=1",
  ).toBe(true);
});

// Usefulness: a secret equal to the token value keeps the origin/main byte result (#2690).
// Not redundant: the path-secret control does not cover a secret that is the token value.
test("a secret equal to the token value keeps the origin/main result", () => {
  const env = { SYNTH_SECRET: TOKEN_2690 };
  const input = `${BASE_2690}?token=${TOKEN_2690}&x=1`;
  const out = redactEnvSecrets(input, env);
  expect(out === `${BASE_2690}?token=[redacted:SYNTH_SECRET]&x=1`).toBe(true);
});

// Usefulness: a real env var named token keeps the origin/main holdsForm result (#2690).
// Not redundant: no other test uses the env name token with a colliding marker form.
test("a variable named token keeps the origin/main marker result", () => {
  const env = { token: "secret-value-2690", OTHER_SECRET: "redacted:token" };
  const input = "a secret-value-2690 b redacted:token c";
  const out = redactEnvSecrets(input, env);
  expect(out === "a [*] b [redacted:OTHER_SECRET] c").toBe(true);
});

// Usefulness: host-hidden scan stays near-linear for one URL run with many params (#2690).
// Not redundant: prior test hid no host; this exercises the host-hidden span scan.
test("redactEnvSecrets scans one host-hidden URL run with many params in bounded time", () => {
  const make = (n) => {
    const params = Array.from({ length: n }, (_, i) => `a=synthseg&token=v${i}x`).join("&");
    return {
      input: `https://raw.githubusercontent.com/f?${params}`,
      env: { A_SECRET: "raw.githubusercontent.com", B_SECRET: "synthseg" },
    };
  };
  const small = make(4000);
  const large = make(16000);
  const t0 = performance.now();
  const outSmall = redactEnvSecrets(small.input, small.env);
  const t1 = performance.now();
  const outLarge = redactEnvSecrets(large.input, large.env);
  const t2 = performance.now();
  expect(/token=v\d/.test(outSmall)).toBe(false);
  expect(/token=v\d/.test(outLarge)).toBe(false);
  expect(t2 - t1 < Math.max(500, (t1 - t0) * 8)).toBe(true);
});

// Usefulness: a secret hides the host of a joined URL while a visible-host URL keeps its result (#2690).
// Not redundant: single-URL rows do not cover a comma or escaped-line-break join across two URLs.
test.each([
  ["comma join, visible host first", ",", "pub", "priv"],
  ["backslash-n join, visible host first", "\\n", "pub", "priv"],
  ["double-backslash-n join, visible host first", "\\\\n", "pub", "priv"],
  ["comma join, hidden host first", ",", "priv", "pub"],
  ["backslash-n join, hidden host first", "\\n", "priv", "pub"],
  ["double-backslash-n join, hidden host first", "\\\\n", "priv", "pub"],
])("masks a token in a joined URL when the secret hides the host (%s)", (_name, join, x, y) => {
  const env = { A_SECRET: "https://raw.githubusercontent.com/priv" };
  const text = `https://raw.githubusercontent.com/${x}/f?token=AAAAAA${join}https://raw.githubusercontent.com/${y}/f?a=1&token=BBBBBB&token=CCCCCC`;
  const expected =
    x === "pub"
      ? `https://raw.githubusercontent.com/pub/f?token=AAAAAA${join}[redacted:A_SECRET]/f?a=1&token=[redacted:token]&token=[redacted:token]`
      : `[redacted:A_SECRET]/f?token=[redacted:token]${join}https://raw.githubusercontent.com/pub/f?a=1&token=[redacted:token]&token=[redacted:token]`;
  const out = redactEnvSecrets(text, env);
  expect(out === expected).toBe(true);
  const cleaned = redactTokenUrls(out);
  expect(cleaned.includes("AAAAAA")).toBe(false);
  expect(cleaned.includes("BBBBBB")).toBe(false);
  expect(cleaned.includes("CCCCCC")).toBe(false);
});

// Usefulness: a host-like name that ends in the host is not a URL start for host hiding (#2690).
// Not redundant: other rows do not place a host name before the real URL in the same run.
test("a host name that only ends in the host keeps the origin/main token rule", () => {
  const env = { A_SECRET: "https://raw.githubusercontent.com/priv" };
  const text = "https://raw.githubusercontent.com/priv/f?u=xraw.githubusercontent.com&token=DDDDDD";
  const out = redactEnvSecrets(text, env);
  expect(out === "[redacted:A_SECRET]/f?u=xraw.githubusercontent.com&token=[redacted:token]").toBe(
    true,
  );
});

// Usefulness: a run of many comma-joined host-hidden URLs scans in near-linear time (#2690).
// Not redundant: the prior time case has one URL, not many joined URLs.
test("redactEnvSecrets scans many comma-joined host-hidden URLs in bounded time", () => {
  const make = (n) => {
    const input = Array.from(
      { length: n },
      (_, i) => `https://raw.githubusercontent.com/f?token=v${i}x`,
    ).join(",");
    return { input, env: { A_SECRET: "raw.githubusercontent.com" } };
  };
  const small = make(4000);
  const large = make(16000);
  const t0 = performance.now();
  const outSmall = redactEnvSecrets(small.input, small.env);
  const t1 = performance.now();
  const outLarge = redactEnvSecrets(large.input, large.env);
  const t2 = performance.now();
  expect(/token=v\d/.test(outSmall)).toBe(false);
  expect(/token=v\d/.test(outLarge)).toBe(false);
  expect(t2 - t1 < Math.max(500, (t1 - t0) * 8)).toBe(true);
});

// Usefulness: a hidden host masks later token values when a host text continues the same run (#2690).
// Not redundant: other rows cover single-part URLs, not path or query host texts, run resets, or shrink.
const P_2690 = "https://raw.githubusercontent.com/priv";
test.each([
  [
    "path host text in lower case",
    { A_SECRET: P_2690 },
    `${P_2690}/raw.githubusercontent.com/f?token=DDDDDD`,
    "[redacted:A_SECRET]/raw.githubusercontent.com/f?token=[redacted:token]",
    {},
  ],
  [
    "path host text in upper case",
    { A_SECRET: P_2690 },
    `${P_2690}/RAW.GITHUBUSERCONTENT.COM/f?token=DDDDDD`,
    "[redacted:A_SECRET]/RAW.GITHUBUSERCONTENT.COM/f?token=[redacted:token]",
    {},
  ],
  [
    "query host text",
    { A_SECRET: P_2690 },
    `${P_2690}/f?mirror=raw.githubusercontent.com&token=DDDDDD`,
    "[redacted:A_SECRET]/f?mirror=raw.githubusercontent.com&token=[redacted:token]",
    {},
  ],
  [
    "query host text with shrink",
    { A_SECRET: P_2690 },
    `${P_2690}/f?mirror=raw.githubusercontent.com&token=DDDDDD`,
    "[*]/f?mirror=raw.githubusercontent.com&[*]",
    { shrink: true },
  ],
  [
    "run end resets hidden host",
    { A_SECRET: P_2690 },
    `${P_2690}/f?token=AAAAAA https://raw.githubusercontent.com/pub/f?token=BBBBBB`,
    "[redacted:A_SECRET]/f?token=[redacted:token] https://raw.githubusercontent.com/pub/f?token=BBBBBB",
    {},
  ],
  [
    "path host text hidden by a path secret",
    { A_SECRET: "/raw.githubusercontent.com/keep" },
    "https://raw.githubusercontent.com/o/raw.githubusercontent.com/keep/f?token=DDDDDD",
    "https://raw.githubusercontent.com/o[redacted:A_SECRET]/f?token=[redacted:token]",
    {},
  ],
])(
  "a hidden host stays hidden for host text in the same run (%s)",
  (_name, env, input, expected, options) => {
    const out = redactEnvSecrets(input, env, options);
    expect(out === expected).toBe(true);
  },
);

// Requirement: onReplace reports each replacement, so a caller can move offsets to the result (issue #2762).
// Usefulness: covers several scans and the fallback that replaces the whole text.
test("redactEnvSecrets reports each replacement of each scan", () => {
  const env = { A_SECRET: "yyyyyyy[*]", B_SECRET: "redacted" };
  const text = `${"y".repeat(56)}redacted end`;
  const scans = [];
  const out = redactEnvSecrets(text, env, { onReplace: (replaced) => scans.push(replaced) });
  let length = text.length;
  for (const scan of scans) {
    expect(scan.at(-1)[1]).toBeLessThanOrEqual(length);
    for (const [start, end, size] of scan) length += size - (end - start);
  }
  expect(out).toBe("[*]");
  expect(length).toBe(out.length);
});
