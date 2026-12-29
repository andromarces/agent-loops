import { expect, test, vi } from "vite-plus/test";
import {
  boundedDetail,
  childRan,
  cleanTerminalText,
  clearRoleSession,
  closingText,
  failedWithLine,
  lastClosingMessage,
  reportText,
  setMainLoopUsage,
  setUsageOrDelete,
  singleSessionId,
  stderrDetail,
  structuredDetail,
  turnExecOptions,
} from "../../src/agents/shared.mjs";
import { parseReportRecord } from "../../src/lib/report-record.mjs";

// Usefulness: pins the presence rules every adapter relies on, so a refactor of the shared setter cannot change what a turn records.
test("setUsageOrDelete stores a reported value and deletes the field when none was reported", () => {
  const state = { usage: { mainLoop: { stale: true } } };

  setUsageOrDelete(state, { totalCostUsd: 1 });
  expect(state.usage).toEqual({ totalCostUsd: 1 });

  setUsageOrDelete(state, undefined);
  expect("usage" in state).toBe(false);

  state.usage = { stale: true };
  setUsageOrDelete(state, null);
  expect("usage" in state).toBe(false);
});

// Usefulness: a reported empty object is real usage, while absent or null must not leave a stale value behind.
test("setMainLoopUsage keeps an empty object and deletes on absent or null usage", () => {
  const state = {};

  setMainLoopUsage(state, {});
  expect(state.usage).toEqual({ mainLoop: {} });

  setMainLoopUsage(state, undefined);
  expect("usage" in state).toBe(false);

  state.usage = { mainLoop: { stale: true } };
  setMainLoopUsage(state, null);
  expect("usage" in state).toBe(false);
});

// Usefulness: pins the one failure-detail bound both adapters use (issue #1407): the flattened
// text, ellipsis included, never exceeds the limit, and shorter text keeps its single line.
test("boundedDetail flattens to one line and counts the ellipsis inside the limit", () => {
  const limit = 10;

  expect(boundedDetail("line one\n  line two", limit)).toBe("line on...");
  expect(boundedDetail("line one\n  line two", limit)).toHaveLength(limit);
  expect(boundedDetail("short\n text", limit)).toBe("short text");
});

// Usefulness: verifies the bound holds below the ellipsis length too (issue #1407), so a small
// limit cannot produce output longer than the limit it names.
test("boundedDetail never exceeds a limit shorter than the ellipsis", () => {
  expect(boundedDetail("abcd", 3)).toBe("...");
  expect(boundedDetail("abcd", 2)).toBe("..");
  expect(boundedDetail("abcd", 1)).toBe(".");
  expect(boundedDetail("abcd", 0)).toBe("");

  for (const limit of [0, 1, 2, 3, 4, 5]) {
    expect(boundedDetail("abcdef", limit).length).toBeLessThanOrEqual(limit);
  }
});

// Usefulness: verifies boundedDetail replaces a surrogate pair split at its cut, which plain text cases cannot show.
test("boundedDetail keeps the limit and replaces a surrogate pair split at the cut", () => {
  const split = boundedDetail(`${"a".repeat(6)}😀bbb`, 10);
  expect(split.isWellFormed()).toBe(true);
  expect(split).toHaveLength(10);
  expect(split.endsWith("...")).toBe(true);
  const intact = boundedDetail(`${"a".repeat(5)}😀bbbb`, 10);
  expect(intact).toBe(`${"a".repeat(5)}😀...`);
});

// Usefulness: verifies an internal stdout end counts as a turn that ran and not as a spawn failure.
// Not redundant: no other shared case covers the exit code absent on the internal stop identity.
test("childRan treats an internal stdout end as a turn that ran", () => {
  const stopped = { name: "ExecError", exitCode: null, streamEnded: true };
  const notStarted = { name: "ExecError", exitCode: null, streamEnded: false };
  expect(childRan(stopped)).toBe(true);
  expect(childRan(notStarted)).toBe(false);
});

// Usefulness: verifies a missing-session line never matches an internal stdout end.
// Not redundant: the exit code 1 bytes alone can match a spawned turn's missing-session line.
test("failedWithLine rejects an internal stdout end", () => {
  const error = {
    name: "ExecError",
    exitCode: 1,
    streamEnded: true,
    stdout: "",
    stderr: "missing\n",
  };
  expect(failedWithLine(error, "missing")).toBe(false);
});

// Usefulness: pins the exec options every adapter passes for a turn, so an absent env or spawn hook never reaches `exec` as an explicit undefined that changes its behavior.
test("turnExecOptions maps turn options to exec options and omits an absent env and spawn hook", () => {
  const onTurnChild = () => {};
  const signal = new AbortController().signal;
  const env = { A: "1" };

  expect(
    turnExecOptions(
      { cwd: "/dir", timeout: 5, signal, role: "worker", env, onTurnChild },
      "prompt",
    ),
  ).toEqual({
    cwd: "/dir",
    input: "prompt",
    timeout: 5,
    signal,
    role: "worker",
    env,
    onSpawn: onTurnChild,
    // Every adapter turn asks for the Windows turn end step, through this one builder.
    windowsTurnEnd: true,
  });

  const bare = turnExecOptions({ cwd: "/dir" }, "prompt");
  expect("env" in bare).toBe(false);
  expect("onSpawn" in bare).toBe(false);
  expect(bare.input).toBe("prompt");
});

// Usefulness: acceptance (#2288) — a cleanup survivor reaches the turn-end callback of exec.
test("turnExecOptions passes the turn-end survivor callback to exec", () => {
  const onTurnEndSurvivors = () => {};
  expect(turnExecOptions({ cwd: "/dir", onTurnEndSurvivors }, "prompt")).toEqual({
    cwd: "/dir",
    input: "prompt",
    windowsTurnEnd: true,
    onTurnEndSurvivors,
  });
});

// Usefulness: one valid id repeated across values resolves, so the three adapters keep their shared rule.
test("singleSessionId returns the one id every value names", () => {
  expect(singleSessionId(["sess-1", "sess-1"])).toBe("sess-1");
});

// Usefulness: no evidence, a missing value, a malformed value, and two ids never resolve, so an adapter cannot guess a session.
test("singleSessionId refuses no id, an invalid id, and two ids", () => {
  expect(singleSessionId([])).toBeUndefined();
  expect(singleSessionId(["sess-1", undefined])).toBeUndefined();
  expect(singleSessionId([undefined])).toBeUndefined();
  expect(singleSessionId(["sess-1", null])).toBeUndefined();
  expect(singleSessionId([7, 7])).toBeUndefined();
  expect(singleSessionId(["sess-1", "sess-2"])).toBeUndefined();
});

const JSON_REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion: "ok", why: "ok", blockers: "none" }) +
  "\n```";

// Usefulness: verifies a json run selects the last message that holds an unfenced tagged record,
// and a later Markdown-style line is no attempt (ADR 0190, decision 7).
test("lastClosingMessage selects by the json record attempt", () => {
  expect(lastClosingMessage(["late", JSON_REPORT])).toBe(JSON_REPORT);
  expect(lastClosingMessage([JSON_REPORT, "late"])).toBe(JSON_REPORT);
  expect(lastClosingMessage([JSON_REPORT, "Conclusion: not a record"])).toBe(JSON_REPORT);
  const malformed = "```agent-loop-report\n{";
  expect(lastClosingMessage([JSON_REPORT, malformed])).toBe(malformed);
});

const ESCAPED_JSON_REPORT = `\\${JSON_REPORT}`;
const QUOTED_JSON_REPORT = `\`\`\`text\n${JSON_REPORT}\n\`\`\``;

// Usefulness: verifies an escaped attempt governs only when no message holds an exact one, so an
// earlier exact record is never replaced by a later escaped one (issue #2476).
test("lastClosingMessage selects an escaped attempt only without an exact one", () => {
  expect(lastClosingMessage(["late", ESCAPED_JSON_REPORT])).toBe(ESCAPED_JSON_REPORT);
  expect(lastClosingMessage([ESCAPED_JSON_REPORT, "late"])).toBe(ESCAPED_JSON_REPORT);
  expect(lastClosingMessage([JSON_REPORT, ESCAPED_JSON_REPORT])).toBe(JSON_REPORT);
});

// Usefulness: verifies a quoted exact tag in another message is no attempt, so it does not turn an
// escaped attempt off (issue #2476 review).
test("lastClosingMessage lets an escaped attempt govern beside a quoted exact tag", () => {
  expect(lastClosingMessage([QUOTED_JSON_REPORT, ESCAPED_JSON_REPORT])).toBe(ESCAPED_JSON_REPORT);
  expect(lastClosingMessage([ESCAPED_JSON_REPORT, QUOTED_JSON_REPORT])).toBe(ESCAPED_JSON_REPORT);
});

const INDENTED_JSON_REPORT =
  "   ```agent-loop-report\n" +
  JSON.stringify({ conclusion: "ok", why: "ok", blockers: "none" }) +
  "\n```";

// Usefulness: verifies the json adapter selection keeps an indented tag at its column, so it never
// becomes a record through the shared output path (ADR 0190, decision 1).
test("closingText keeps an indented json tag out of the record", () => {
  expect(lastClosingMessage([INDENTED_JSON_REPORT])).toBe(INDENTED_JSON_REPORT);
  expect(closingText([INDENTED_JSON_REPORT])).toBe(INDENTED_JSON_REPORT);
  expect(parseReportRecord(closingText([INDENTED_JSON_REPORT])).report).toBeNull();
});

// Usefulness: verifies the adapter text helper keeps json indentation and keeps the Markdown trim
// for every Markdown prompt and turn (ADR 0190, decision 1).
test("reportText keeps leading whitespace and trims the end", () => {
  expect(reportText("   ```agent-loop-report\n{}\n```")).toBe("   ```agent-loop-report\n{}\n```");
  expect(reportText("  text  ")).toBe("  text");
});

// Usefulness: clearing a role session drops the body-edit pending mark with the id, so the next full turn decides the mark again for the new session.
test("clearRoleSession clears the session and the body-edit pending mark", () => {
  const state = {
    sessionId: "sess-1",
    sessionUnconfirmed: true,
    conversationReplaced: true,
    bodyEditRulesPending: true,
    taskSentTo: "sess-1",
    sessionPromptBytes: 42,
  };
  clearRoleSession(state);
  expect(state.sessionId).toBeNull();
  expect(state.bodyEditRulesPending).toBeUndefined();
  expect(state.sessionPromptBytes).toBe(0);
});

const ESC = "\x1b";
const colored = (text) => `${ESC}[31m${text}${ESC}[0m`;

// Requirement: a color-formatted path becomes [path] with no escape character (issue #2762).
// Usefulness: covers a POSIX path in both cleaner entry points, where the color code hid the path start.
test("terminal cleanup replaces a color-formatted POSIX path", () => {
  const text = `open ${colored("/opt/example/a.json")} failed`;
  expect(stderrDetail(text, [])).toBe("open [path] failed");
  expect(cleanTerminalText(text, [])).toBe("open [path] failed");
});

// Requirement: a color-formatted Windows path becomes [path] (issue #2762).
// Usefulness: covers the drive form, which has its own path start.
test("terminal cleanup replaces a color-formatted Windows path", () => {
  const text = `open ${colored(String.raw`C:\Users\user\a.js`)} failed`;
  expect(stderrDetail(text, [])).toBe("open [path] failed");
});

// Requirement: a hyperlink, cursor, or charset sequence leaves no text and hides no path (issue #2762).
// Usefulness: covers a link target with a space, which the Node.js strip function keeps on Node 24.
test("terminal cleanup removes hyperlink, cursor, and charset sequences", () => {
  const link = `${ESC}]8;;file:///opt/my dir/a.txt\x07the log${ESC}]8;;${ESC}\\`;
  expect(stderrDetail(`see ${link} now`, [])).toBe("see the log now");
  expect(stderrDetail(`${ESC}[2K${ESC}[1Gopen ${ESC}(B${ESC}[m/opt/a failed`, [])).toBe(
    "open [path] failed",
  );
  expect(stderrDetail("one\vtwo\fthree", [])).toBe("one two three");
});

// Requirement: a sequence inside a secret or a download token defeats no mask (issue #2762).
// Usefulness: covers a split value, and a value that itself holds a control character.
test("terminal cleanup redacts a secret and a token that sequences split", () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "SYNTHETIC-VALUE-0001");
  vi.stubEnv("AGENT_LOOP_OTHER_SECRET", "CONTROL\x07VALUE-0002");
  vi.stubEnv("AGENT_LOOP_TEST_TOKEN", "SLASHED/VALUE-0003");
  try {
    const stderr = `a SYNTHETIC-${ESC}[1mVALUE-0001 b CONTROL\x07VALUE-0002 https://raw.githubusercontent.com/o/r?token=AB${ESC}[0mCDEF`;
    expect(stderrDetail(stderr, [])).toBe(
      "a [redacted:AGENT_LOOP_TEST_SECRET] b [redacted:AGENT_LOOP_OTHER_SECRET] https://raw.githubusercontent.com/o/r?token=[redacted:token]",
    );
    // The session.error path has no earlier redaction than the cleanup.
    expect(cleanTerminalText("CONTROL\x07VALUE-0002", [])).toBe(
      "[redacted:AGENT_LOOP_OTHER_SECRET]",
    );
    expect(stderrDetail(`c SLASHED${ESC}[0m/VALUE-0003`, [])).toBe(
      "c [redacted:AGENT_LOOP_TEST_TOKEN]",
    );
    // A boundary behind a redacted value stays at its place in the shorter or longer text.
    expect(stderrDetail(`SYNTHETIC-${ESC}[1mVALUE-0001 see\x07/opt/a`, [])).toBe(
      "[redacted:AGENT_LOOP_TEST_SECRET] see [path]",
    );
    // A path behind a value that only the second redaction finds has its boundary at the marker.
    expect(stderrDetail(`SYNTHETIC-${ESC}[1mVALUE-0001\\\\srv\\a`, [])).toBe(
      "[redacted:AGENT_LOOP_TEST_SECRET][path]",
    );
    // The stream redaction of an adapter masks only the part before an escaped sequence.
    expect(
      structuredDetail(
        `https://raw.githubusercontent.com/o/r?token=[redacted:token]${ESC}[0mCDEF end`,
        [],
      ),
    ).toBe("https://raw.githubusercontent.com/o/r?token=[redacted:token] end");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a control character that is the only boundary of a path or token host stays a boundary (issue #2762).
// Usefulness: covers the masks that a plain removal of the character loses.
test("terminal cleanup keeps the boundary that a control character gives", () => {
  expect(
    stderrDetail(
      `see\x07/opt/a.json and see${ESC}]0;title\x07/opt/b at\x07raw.githubusercontent.com/o/r?token=ABCDEF`,
      [],
    ),
  ).toBe("see [path] and see [path] at raw.githubusercontent.com/o/r?token=[redacted:token]");
  expect(stderrDetail("in\x07my rel/a.json", ["my rel"])).toBe("in [path]");
});

// Requirement: a known root counts in full with its spaces (issue #2762).
// Usefulness: covers a trailing separator, a Git Bash drive, a quote in the root, and plain text after a root.
test("terminal cleanup replaces a known root that holds a space", () => {
  const roots = [
    "/home/jane doe",
    "/home/jane doe/work app/",
    String.raw`C:\Users\Jane Doe`,
    "/home/o'brien dir",
  ];
  for (const [text, expected] of [
    ["open /home/jane doe/work app/a.json failed", "open [path] failed"],
    [`open ${colored("/home/jane doe/work app/a.json")} failed`, "open [path] failed"],
    [String.raw`open C:\Users\Jane Doe\a.json failed`, "open [path] failed"],
    ["open file:///C:/Users/Jane Doe/a.json failed", "open [path] failed"],
    ["open /c/Users/Jane Doe/a.json failed", "open [path] failed"],
    ["at/home/jane doe/work app/a.json failed", "at[path] failed"],
    ["open '/home/jane doe/work app/a b/c.json' failed", "open '[path]' failed"],
    ["open '/home/o'brien dir/a.json' failed", "open '[path]' failed"],
    ["/home/jane doe/work app is not supported for model", "[path] is not supported for model"],
  ]) {
    expect(stderrDetail(text, roots), text).toBe(expected);
  }
});

// Requirement: a known root ends only at a name boundary (issue #2762).
// Usefulness: covers a sibling name that starts with the root, where the root must not match.
test("terminal cleanup does not match a known root inside a longer name", () => {
  expect(stderrDetail("open /my work/app2/x failed", ["/my work/app"])).toBe(
    "open [path] work/app2/x failed",
  );
});

// Requirement: a known root with no space changes no ordinary text that holds its name (issue #2762).
// Usefulness: covers a model name, an API route, and a media type, which a literal root match corrupts.
test("terminal cleanup keeps ordinary slash text that repeats a short root", () => {
  for (const [text, root] of [
    ["vendor/app", "/app"],
    ["api/v1/chat", "/v1"],
    ["application/json", "/json"],
  ]) {
    expect(stderrDetail(text, [root]), text).toBe(text);
    expect(structuredDetail(text, [root]), text).toBe(text);
  }
});

// Requirement: a known root with a space or a quote is masked wherever it stands (issue #2762).
// Usefulness: covers a root directly after an option prefix or a word, for POSIX and Windows roots.
test("terminal cleanup replaces a spaced root after an option prefix or a word", () => {
  const roots = ["/home/jane doe", String.raw`C:\Users\Jane Doe`];
  for (const [text, expected] of [
    ["-I/home/jane doe/include", "-I[path]"],
    [String.raw`-IC:\Users\Jane Doe\include`, "-I[path]"],
    ["at/home/jane doe/a.json", "at[path]"],
    [String.raw`atC:\Users\Jane Doe\a.json`, "at[path]"],
  ]) {
    expect(stderrDetail(text, roots), text).toBe(expected);
  }
  // A relative root takes its tail, and a second match inside the first one is masked too.
  expect(stderrDetail("open my rel/a failed", ["my rel"])).toBe("open [path] failed");
  expect(stderrDetail("open /my dir/my dir failed", ["/my dir"])).toBe("open [path] failed");
});

// Requirement: a removed terminal sequence unmasks no path and no token (issue #2762).
// Usefulness: covers a sequence that takes a path start, a drive letter, or a token separator with it.
test("terminal cleanup masks a path or token that a sequence cuts into", () => {
  expect(stderrDetail(`open ${ESC}[/home/user/a failed`, [])).toBe("open [path] failed");
  // A lone escape in front of a path takes no part of the mask with it.
  for (const lead of [ESC, `${ESC}(`, "\x9b"]) {
    expect(stderrDetail(`open ${lead}/opt/a failed`, []), lead).toMatch(/^open .?\[path\] failed$/);
  }
  // One path gets one mask, also when a sequence sits inside it.
  expect(stderrDetail(`see\x07/opt/a${ESC}[0m/b${ESC}[1m/c`, [])).toBe("see [path]");
  expect(stderrDetail(`open ${ESC}[${String.raw`C:\Users\user`} failed`, [])).toBe(
    "open [path] failed",
  );
  expect(stderrDetail(`raw.githubusercontent.com/o/r${ESC}?token=ABCDEF`, [])).toBe(
    "raw.githubusercontent.com/o/rtoken=[redacted:token]",
  );
});

// Requirement: a path behind a download token is masked, also in text with a sequence (issue #2762).
// Usefulness: covers a UNC path that has a boundary only behind the token marker.
test("terminal cleanup masks a path that follows a download token", () => {
  const url = "raw.githubusercontent.com/o/r?token=";
  expect(stderrDetail(`${url}a-${String.raw`\\QQ`}${ESC}[0m end`, [])).toBe(
    `${url}[redacted:token][path] end`,
  );
  // A root behind a marker that an earlier redaction wrote is matched in full.
  expect(
    stderrDetail(`${url}[redacted:token]/opt/QQ Records/a${ESC}[0m end`, ["/opt/QQ Records"]),
  ).toBe(`${url}[redacted:token][path] end`);
});

// Requirement: a secret value that a token mark completes is redacted, as on main (issue #2762).
// Usefulness: covers the redaction after the marks, in text with a sequence.
test("terminal cleanup redacts a value that a token mark completes", () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "token],QZQZQZQZ");
  try {
    const text = `raw.githubusercontent.com/o/r?token=abc,QZQZQZQZ${ESC}[0m`;
    expect(stderrDetail(text, [])).not.toContain("QZQZ");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a quote inside a known root cuts no mask (issue #2762).
// Usefulness: covers a quoted path with a space behind the root, and an open quote before the root.
test("terminal cleanup masks around a quote inside a known root", () => {
  const roots = ["/home/o'brien dir"];
  expect(stderrDetail("open 'file:///home/o'brien dir/a b.json' failed", roots)).toBe(
    "open '[path]' failed",
  );
  expect(stderrDetail("'/s t /home/o'brien dir", roots)).toBe("'[path]");
});

// Requirement: a known root counts in full when a color code splits it (issue #2762).
// Usefulness: covers the ripgrep form, where a mask of the path prefix broke the root match.
test("terminal cleanup replaces a spaced root that a color code splits", () => {
  const rg = (text) => `${ESC}[0m${ESC}[1m${colored(text)}`;
  const windows = String.raw`C:\Client Records\work`;
  const quote = "/opt/O'Brien Records/work";
  const rows = [
    [`/opt/${rg("Client")} Records/work/config.json`, "/opt/Client Records/work"],
    [`C:\\${rg("Client")} Records\\work\\config.json`, windows],
    [`/c/${rg("Client")} Records/work/config.json`, windows],
  ];
  for (const [path, root] of rows) {
    expect(stderrDetail(`open ${path} failed`, [root]), path).toBe("open [path] failed");
  }
  expect(
    stderrDetail(`open '/opt/O'${rg("Brien")} Records/work/config.json' failed`, [quote]),
  ).toBe("open '[path]' failed");
});

// Requirement: a terminal sequence at any position of a match unmasks no part of it (issue #2762).
// Usefulness: covers each split point of each match kind, with each form of sequence end.
test("terminal cleanup masks a match that a sequence splits at any position", () => {
  // Each sensitive part holds Q, Z, J, or a digit, and no other output text does.
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "QZQZ/JQZJ-0000");
  const roots = ["/opt/QQ Records/work", "/opt/Z'Q Records/work"];
  const matches = [
    "/opt/QQ Records/work/ZZ.json",
    "/opt/Z'Q Records/work/JJ.json",
    "'/opt/Z'Q Records/work/JJ.json'",
    "'/home/QQ/Z J.json'",
    "file:///home/QQ/ZZ",
    "~/QQ/ZZ",
    String.raw`C:\QQ\ZZ`,
    String.raw`\\QQ\ZZ`,
    "https://raw.githubusercontent.com/o/r?token=8264197",
    "QZQZ/JQZJ-0000",
    "https://raw.githubusercontent.com/o/r?token=82QZQZ/JQZJ-0000",
    "token=[redacted:token]QQ/ZZ",
  ];
  const sequences = [colored(""), "\x07", `${ESC}]0;t\x07`, `${ESC}]0;t${ESC}\\`, `${ESC}(B`];
  const shown = [];
  try {
    for (const match of matches) {
      for (const sequence of sequences) {
        for (let at = 1; at < match.length; at++) {
          const text = `open ${match.slice(0, at)}${sequence}${match.slice(at)} failed`;
          const out = stderrDetail(text, roots);
          if (/[QZJ\d]/.test(out)) shown.push(`${JSON.stringify(text)} -> ${out}`);
        }
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
  expect(shown).toEqual([]);
});

// Requirement: text with no terminal sequence and no known spaced root stays as on main (issue #2762).
// Usefulness: covers a marker rest, a home-relative user name, a relative root, and a root in a URL.
test("terminal cleanup keeps plain text that holds no path", () => {
  const text = "token=[redacted:token]x ~jane/a in the app https://example.com/home/user/docs";
  expect(stderrDetail(text, ["/home/user", "app"])).toBe(text);
});

// Requirement: repeated unterminated terminal sequences do not slow the cleanup (issue #2762).
// Usefulness: covers the one-byte hyperlink introducer, which a scan to the line end made quadratic.
test("terminal cleanup removes repeated unterminated hyperlink introducers", () => {
  expect(cleanTerminalText("\x9d".repeat(3) + "a \x9d8;;b\x07c", [])).toBe("a c");
});

// Requirement: a dropped line leaves no part of a secret that spans lines (issue #2762).
// Usefulness: covers the redaction before the line filter, where a filter on raw text splits the value.
test("terminal cleanup redacts a multi-line secret before it drops a line", () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "SYNTHETIC-HEAD-0004\nSYNTHETIC-TAIL-0004");
  try {
    const stderr = "DROP SYNTHETIC-HEAD-0004\nSYNTHETIC-TAIL-0004\nkept";
    expect(stderrDetail(stderr, [], (line) => line.startsWith("DROP"))).toBe("kept");
  } finally {
    vi.unstubAllEnvs();
  }
});
