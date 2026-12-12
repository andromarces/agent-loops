import { expect, test } from "vite-plus/test";
import {
  boundedDetail,
  closingText,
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

const CLOSING = "Conclusion: c.\nWhy: w.\nBlockers: none";

// Usefulness: pins the selection rule the Codex and Copilot adapters share (issue #449): the last message that holds a closing block attempt wins, parseable or not, and a turn with none keeps the last message.
test("lastClosingMessage picks the last message with a closing block attempt, else the last message", () => {
  const first = `a\n${CLOSING}`;
  const second = `b\n${CLOSING.replace("c.", "later")}`;

  expect(lastClosingMessage([first, "late"])).toBe(first);
  expect(lastClosingMessage([first, second, "late"])).toBe(second);
  expect(lastClosingMessage([first, "Conclusion: only"])).toBe("Conclusion: only");
  expect(lastClosingMessage([first, "Blockers:\n- x"])).toBe("Blockers:\n- x");
  expect(lastClosingMessage([first, "**Verdict**: reject"])).toBe("**Verdict**: reject");
  expect(lastClosingMessage([first, "The conclusion is none yet."])).toBe(first);
  expect(lastClosingMessage(["x", "y"])).toBe("y");
});

// Usefulness: verifies a final plain heading report replaces an earlier colon report, so the last
// closing block wins whatever its label form (issue #1989).
test("lastClosingMessage picks a final plain heading report", () => {
  const stale = "Conclusion: stale\nWhy: stale\nBlockers: none";
  const fresh = "Conclusion\nfresh\n\nWhy\nfresh\n\nBlockers\nnone";

  expect(lastClosingMessage([stale, fresh])).toBe(fresh);
});

// Usefulness: verifies an all-bold report with no colon labels governs as the plain heading report
// does, so a later acknowledgment message does not replace it (issue #2020 review).
test("lastClosingMessage picks an all-bold heading report over a later acknowledgment", () => {
  const report =
    "**Conclusion**\nThe run landed.\n\n**Why**\nThe tests passed.\n\n**Blockers**\nnone";
  const plain = report
    .replaceAll("**Conclusion**", "Conclusion")
    .replaceAll("**Why**", "Why")
    .replaceAll("**Blockers**", "Blockers");
  const acknowledgment = "Acknowledged.";

  expect(lastClosingMessage([report, acknowledgment])).toBe(report);
  expect(lastClosingMessage([plain, acknowledgment])).toBe(plain);
});

// Usefulness: verifies a later message with only fenced or prose lone label lines is no attempt, so
// the completed report still governs (issue #1989).
test("lastClosingMessage keeps the report before a later non-closing lone label line", () => {
  const report = "Conclusion: done\nWhy: ok\nBlockers: none";
  const fenced = "The run printed:\n```\nChecks\n- a\n```";
  const prose = "I read the labels:\n\nChecks\n\nThe gate is green.";

  expect(lastClosingMessage([report, fenced])).toBe(report);
  expect(lastClosingMessage([report, prose])).toBe(report);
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
  expect(lastClosingMessage(["late", JSON_REPORT], "json")).toBe(JSON_REPORT);
  expect(lastClosingMessage([JSON_REPORT, "late"], "json")).toBe(JSON_REPORT);
  expect(lastClosingMessage([JSON_REPORT, "Conclusion: not a record"], "json")).toBe(JSON_REPORT);
  const malformed = "```agent-loop-report\n{";
  expect(lastClosingMessage([JSON_REPORT, malformed], "json")).toBe(malformed);
});

const INDENTED_JSON_REPORT =
  "   ```agent-loop-report\n" +
  JSON.stringify({ conclusion: "ok", why: "ok", blockers: "none" }) +
  "\n```";

// Usefulness: verifies the json adapter selection keeps an indented tag at its column, so it never
// becomes a record through the shared output path (ADR 0190, decision 1).
test("closingText keeps an indented json tag out of the record", () => {
  expect(lastClosingMessage([INDENTED_JSON_REPORT], "json")).toBe(INDENTED_JSON_REPORT);
  expect(closingText([INDENTED_JSON_REPORT], "json")).toBe(INDENTED_JSON_REPORT);
  expect(parseReportRecord(closingText([INDENTED_JSON_REPORT], "json")).report).toBeNull();
});

// Usefulness: verifies the adapter text helper keeps json indentation and keeps the Markdown trim
// for every Markdown prompt and turn (ADR 0190, decision 1).
test("reportText keeps json indentation and trims markdown text", () => {
  expect(reportText("   ```agent-loop-report\n{}\n```", "json")).toBe(
    "   ```agent-loop-report\n{}\n```",
  );
  expect(reportText("  text  ", "markdown")).toBe("text");
});
