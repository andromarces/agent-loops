import { expect, test } from "vite-plus/test";
import {
  boundedDetail,
  childRan,
  clearRoleSession,
  closingText,
  failedWithLine,
  lastClosingMessage,
  reportText,
  setMainLoopUsage,
  setUsageOrDelete,
  singleSessionId,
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
