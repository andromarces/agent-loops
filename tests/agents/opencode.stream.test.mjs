import { afterEach, expect, test, vi } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
import {} from "../../src/lib/log.mjs";
import { parseReportRecord } from "../../src/lib/report-record.mjs";
import {
  parseFindings,
  parseMatches,
  parseMergedFindings,
  selectAuditMessage,
  validateMatches,
} from "../../src/batch/audit-prompts.mjs";
import { textEvent } from "./opencode-helpers.mjs";

// `cleanRepoGit` doubles every Git guard and read of this case; `tests/git-helpers.mjs` lists them.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

afterEach(() => {
  gitDouble.answer = null;
});

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

// The dispatch path logs through several entry points, so the mock names them all
// rather than leaving the role and snapshot modules with undefined imports.
vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  setVerbose: vi.fn(),
  setLogsToStderr: vi.fn(),
}));

/** Runs root and temp repo for the dispatch test, removed after it. */

/** Streams `events` (JSON lines) as an opencode turn and returns the response text. */

async function runWithEvents(...events) {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events.join("\n"), stderr: "" });
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  return runOpenCode(state, "oc prompt", { cwd: "/dir" });
}

/** Runs one opencode turn and returns the response text with the adapter state it set. */

/** Streams `text` as the response of an opencode turn and returns the response text. */

// Usefulness: verifies parts of one message still join without a break, so the token-boundary
// split rule of issue #316 holds and an always-newline join cannot pass (issue #458).
test("opencode joins parts of one message without a line break", async () => {
  const response = await runWithEvents(
    textEvent("The fix changes the join so the", "msg-1"),
    textEvent(" block parses.", "msg-1"),
  );

  expect(response).toBe("The fix changes the join so the block parses.");
});

// Usefulness: verifies a report heading word inside prose gains no line break, so the sentence stays
// glued as the plain join does (issue #2023 decision).
test("opencode keeps a heading word inside prose as the plain join does", async () => {
  const parts = ["Conclusion\ndone.", "The Why is explained in the notes."];

  const response = await runWithEvents(...parts.map((part) => textEvent(part, "msg-1")));

  expect(response).toBe(parts.join(""));
});

// Usefulness: verifies a bold heading part with more text stays glued after whitespace, as the plain
// join does, so the docs state the whitespace condition (issue #2023 review, blocker 3).
test("opencode keeps a bold heading part with more text glued after whitespace", async () => {
  const parts = ["Working on it. ", "**Why**\nreason here"];

  const response = await runWithEvents(...parts.map((part) => textEvent(part, "msg-1")));

  expect(response).toBe("Working on it. **Why**\nreason here");
});

// Usefulness: verifies a timed-out first turn keeps the session id its partial stream printed, so
// the next turn resumes it (issue #360). A resumed turn keeps its stored id.
test("opencode keeps the session id from a failed first turn", async () => {
  const stdout = JSON.stringify({ type: "step_start", sessionID: "ses-failed", part: {} });
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("opencode timed out."), { stdout, stderr: "", timedOut: true }),
  );
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await expect(runOpenCode(state, "p", { cwd: "/dir" })).rejects.toThrow("timed out");
  expect(state.sessionId).toBe("ses-failed");

  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("opencode exited."), { stdout, stderr: "", exitCode: 1 }),
  );
  const resumed = { kind: "opencode", sessionId: "ses-stored", model: null, effort: null };
  await expect(runOpenCode(resumed, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(resumed.sessionId).toBe("ses-stored");
});

// Usefulness: verifies a first turn that reports a session and then fails response validation keeps
// the session id, as issue #360 requires of every adapter error path.
test("opencode keeps the session id when a first turn fails response validation", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ type: "step_start", sessionID: "ses-validated", part: {} }),
    stderr: "",
  });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await expect(runOpenCode(state, "p", { cwd: "/dir" })).rejects.toThrow("response text");
  expect(state.sessionId).toBe("ses-validated");
});

// Usefulness: verifies a successful result whose session id is truthy but not a string, such as a
// number or an object, fails the turn with a clear error instead of returning success with no
// stored id. A first turn keeps no id, and a resumed turn keeps its stored id (issue #360).
test.each([
  ["a number", 42],
  ["an object", { id: "x" }],
])("opencode rejects %s as the reported session id", async (_name, id) => {
  const stdout = [
    { type: "step_start", sessionID: id, part: {} },
    { type: "text", sessionID: id, part: { text: "ok" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const first = { kind: "opencode", sessionId: null, model: null, effort: null };
  await expect(runOpenCode(first, "p", { cwd: "/dir" })).rejects.toThrow(
    "opencode did not return a session ID.",
  );
  expect(first.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const resumed = { kind: "opencode", sessionId: "stored", model: null, effort: null };
  await expect(runOpenCode(resumed, "p", { cwd: "/dir" })).rejects.toThrow(
    "opencode did not return a session ID.",
  );
  expect(resumed.sessionId).toBe("stored");
});

// Usefulness: verifies the adapter selects the first truthy id (an empty id is skipped), then validates
// that selected id, so a later valid id never rescues an invalid or mismatched selected one. A
// resumed turn keeps its stored id on every failure (issue #360).
test.each([
  ["invalid then valid, first turn", [42, "good"], null, "ERR_ID"],
  ["empty then valid, first turn", ["", "good"], null, "good"],
  ["valid then different valid, first turn", ["a", "b"], null, "a"],
  ["invalid then stored, resumed turn", [42, "stored"], "stored", "ERR_ID"],
  ["different then stored, resumed turn", ["other", "stored"], "stored", "ERR_MISMATCH"],
  ["stored then different, resumed turn", ["stored", "other"], "stored", "stored"],
  ["empty then stored, resumed turn", ["", "stored"], "stored", "stored"],
])("opencode selects then validates the id: %s", async (_name, ids, requested, expected) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      ...ids.map((id) => ({ type: "step_start", sessionID: id, part: {} })),
      { type: "text", part: { text: "ok" } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
    stderr: "",
  });
  const state = { kind: "opencode", sessionId: requested, model: null, effort: null };
  const call = runOpenCode(state, "p", { cwd: "/dir" });

  if (expected === "ERR_ID" || expected === "ERR_MISMATCH") {
    await expect(call).rejects.toThrow(
      expected === "ERR_ID"
        ? "opencode did not return a session ID."
        : "opencode did not resume the expected session.",
    );
    expect(state.sessionId).toBe(requested);
  } else {
    await expect(call).resolves.toBe("ok");
    expect(state.sessionId).toBe(expected);
  }
});

const JSON_REPORT_ACCEPT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "ok",
    why: "ok",
    blockers: "none",
    checks: "node --test",
    verdict: "accept",
  }) +
  "\n```";

/** Streams events as one opencode turn and returns the response text. */
async function runJsonEvents(...events) {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events.join("\n"), stderr: "" });
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  return runOpenCode(state, "oc prompt", { cwd: "/dir" });
}

// Usefulness: verifies the reviewer-only Codex sandbox input changes no opencode invocation, so the
// opt-in reaches Codex alone (issue #421).
test("opencode invocation is identical with the reviewer sandbox input on and off", async () => {
  vi.mocked(exec).mockClear();
  const reply = { stdout: textEvent("ok"), stderr: "" };
  vi.mocked(exec).mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
  const turn = (extra) =>
    runOpenCode({ kind: "opencode", sessionId: null, model: null, effort: null }, "p", {
      cwd: "/dir",
      readOnly: true,
      ...extra,
    });

  await turn({});
  await turn({ sandbox: "workspace-write" });

  const [off, on] = vi.mocked(exec).mock.calls;
  const shape = ([command, args, options]) => [
    command,
    args,
    { ...options, onStdoutData: typeof options.onStdoutData },
  ];
  expect(shape(on)).toEqual(shape(off));
  expect(typeof off[2].onStdoutData).toBe("function");
});

// Usefulness: verifies a later message with no record leaves the governing record in force, so a
// late answer cannot defeat it (ADR 0190, decision 7).
test("opencode keeps a json record before a later message with no attempt", async () => {
  const response = await runJsonEvents(
    textEvent(JSON_REPORT_ACCEPT, "msg-1"),
    textEvent("The watcher finished.", "msg-2"),
  );

  expect(response).toBe(JSON_REPORT_ACCEPT);
});

// Usefulness: verifies an unidentified multi-part accept throws, because the parts cannot prove
// they belong to one message (ADR 0190, decision 7).
test("opencode refuses an unidentified split json accept", async () => {
  const middle = Math.floor(JSON_REPORT_ACCEPT.length / 2);
  await expect(
    runJsonEvents(
      textEvent(JSON_REPORT_ACCEPT.slice(0, middle)),
      textEvent(JSON_REPORT_ACCEPT.slice(middle)),
    ),
  ).rejects.toThrow("spans unidentified parts");
});

// Usefulness: verifies an indented json tag across unidentified parts is no record, because the
// OpenCode join passes the untrimmed parts to the column-0 validator (ADR 0190, decision 1).
test("opencode keeps an indented json tag out of the record across unidentified parts", async () => {
  const middle = JSON_REPORT_ACCEPT.indexOf("\n", 1) + 1;
  const response = await runJsonEvents(
    textEvent(`   ${JSON_REPORT_ACCEPT.slice(0, middle)}`),
    textEvent(JSON_REPORT_ACCEPT.slice(middle)),
  );

  expect(response.startsWith("   ```agent-loop-report")).toBe(true);
  expect(parseReportRecord(response, { reviewer: true }).report).toBeNull();
});

// Usefulness: verifies two json record attempts in interleaved messages throw, so no later attempt
// can govern an earlier one (ADR 0190, decision 7).
test("opencode refuses interleaved json record attempts", async () => {
  await expect(
    runJsonEvents(
      textEvent(JSON_REPORT_ACCEPT, "msg-a"),
      textEvent(JSON_REPORT_ACCEPT, "msg-b"),
      textEvent("late", "msg-a"),
    ),
  ).rejects.toThrow("interleaved messages");
});

// Usefulness: verifies a json run never joins message groups to form a record, so a fence opened in
// one message and closed in later unidentified parts cannot produce an accept (ADR 0190,
// decision 7).
test("opencode does not fall back across messages for a json record", async () => {
  const response = await runJsonEvents(
    textEvent("```text\n", "msg-a"),
    textEvent("```\n```agent-loop-report\n"),
    textEvent(
      `${JSON.stringify({
        conclusion: "ok",
        why: "ok",
        blockers: "none",
        checks: "node --test",
        verdict: "accept",
      })}\n\`\`\``,
    ),
  );

  expect(parseReportRecord(response, { reviewer: true }).report).toBeNull();
});
const findingsDocument = (count) =>
  JSON.stringify({
    findings: Array.from({ length: count }, (_, i) => ({
      title: "t" + i,
      body: "b",
      evidence: "e",
    })),
  });
const fencedFindings = (count) => "```json\n" + findingsDocument(count) + "\n```";
const expectedFinding = [{ title: "t0", body: "b", evidence: "e", existingIssue: null }];

async function runOpenCodeAudit(messages, parse = parseFindings) {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: messages.map((text, i) => textEvent(text, "msg-" + (i + 1))).join("\n"),
    stderr: "",
  });
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", separateMessages: true });
  return selectAuditMessage(state.assistantMessages, parse);
}

// Usefulness: verifies an opencode audit turn selects the last message that parses as findings, so commentary before an unfenced findings document does not hide it.
test("opencode audit turn parses findings from the final unfenced document", async () => {
  const response = await runOpenCodeAudit(["Looking at the revision now.", findingsDocument(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies an opencode audit turn selects the last message that parses as findings, so later valid findings win over an earlier empty findings document.
test("opencode audit turn parses later findings over an earlier empty document", async () => {
  const response = await runOpenCodeAudit([fencedFindings(0), fencedFindings(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies an opencode audit turn selects the last message that parses as findings, so fenced findings survive a late acknowledgment.
test("opencode audit turn parses findings before a late acknowledgment", async () => {
  const response = await runOpenCodeAudit([fencedFindings(1), "Noted the late event."]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});
// Usefulness: verifies a opencode audit turn selects the last message that parses as findings, so a Conclusion line inside a finding body does not act as a report label.
test("opencode audit turn parses findings whose body holds a Conclusion line before a late acknowledgment", async () => {
  const doc = JSON.stringify({
    findings: [
      { title: "reload", body: "Conclusion: reload loses a stored setting.", evidence: "e" },
    ],
  });
  const response = await runOpenCodeAudit(["```json\n" + doc + "\n```", "Noted the late event."]);
  expect(parseFindings(response)).toEqual([
    {
      title: "reload",
      body: "Conclusion: reload loses a stored setting.",
      evidence: "e",
      existingIssue: null,
    },
  ]);
});

// Usefulness: verifies a opencode audit turn with no findings document in any message selects the final message, so the audit parser rejects the reply as before.
test("opencode audit turn rejects a reply with no findings document in any message", async () => {
  const response = await runOpenCodeAudit(["Working on it.", "No findings document here."]);
  expect(parseFindings(response)).toBeNull();
});
// Usefulness: verifies a opencode match phase selects the last message that parses as a match document, so a match document survives a late acknowledgment.
test("opencode match phase parses a match document before a late acknowledgment", async () => {
  const doc = JSON.stringify({ matches: [{ id: 0, existingIssue: 7 }] });
  const response = await runOpenCodeAudit(
    ["```json\n" + doc + "\n```", "Noted the late event."],
    parseMatches,
  );
  expect(parseMatches(response)).toEqual([{ id: 0, existingIssue: 7 }]);
});

// Usefulness: verifies a opencode merge phase selects the last message that parses as a valid merge document with sources, so it survives a plain findings recap.
test("opencode merge phase parses a merge document before a findings recap", async () => {
  const doc = JSON.stringify({
    findings: [{ title: "t", body: "b", evidence: "e", sources: [0] }],
  });
  const response = await runOpenCodeAudit(
    ["```json\n" + doc + "\n```", fencedFindings(1)],
    parseMergedFindings,
  );
  expect(parseMergedFindings(response)).toEqual([
    { sources: [0], title: "t", body: "b", evidence: "e", existingIssue: null },
  ]);
});

// Usefulness: verifies a opencode match phase with no match document in any message falls back to the final message, so validation refuses the reply as before.
test("opencode match phase refuses a reply with no match document in any message", async () => {
  const response = await runOpenCodeAudit(
    ["Working on it.", "No match document here."],
    parseMatches,
  );
  expect(validateMatches(parseMatches(response), [0], [7])).toBeNull();
});

const ESCAPED_JSON_REPORT_ACCEPT = "\\" + JSON_REPORT_ACCEPT;

// Usefulness: verifies an escaped record governs when no message holds an exact one, and it still
// validates (issue #2476).
test("opencode joins an escaped json record", async () => {
  const response = await runJsonEvents(textEvent(ESCAPED_JSON_REPORT_ACCEPT, "msg-1"));

  expect(response).toBe(ESCAPED_JSON_REPORT_ACCEPT);
  expect(parseReportRecord(response, { reviewer: true }).verdict).toBe("accept");
});

// Usefulness: verifies a quoted exact tag in another message is no attempt, so it does not turn an
// escaped attempt off (issue #2476 review).
test("opencode lets an escaped message govern beside a quoted exact tag", async () => {
  const quoted = `\`\`\`text\n${JSON_REPORT_ACCEPT}\n\`\`\``;
  const response = await runJsonEvents(
    textEvent(quoted, "msg-a"),
    textEvent(ESCAPED_JSON_REPORT_ACCEPT, "msg-b"),
  );

  expect(response).toBe(ESCAPED_JSON_REPORT_ACCEPT);
});

// Usefulness: verifies an exact record is never replaced by a later escaped one (issue #2476).
test("opencode keeps an exact json record over a later escaped one", async () => {
  const response = await runJsonEvents(
    textEvent(JSON_REPORT_ACCEPT, "msg-1"),
    textEvent(ESCAPED_JSON_REPORT_ACCEPT, "msg-2"),
  );

  expect(response).toBe(JSON_REPORT_ACCEPT);
});

// Usefulness: verifies interleaved escaped attempts throw as exact ones do, so an escaped accept is
// never easier to get (issue #2476).
test("opencode refuses interleaved escaped json record attempts", async () => {
  await expect(
    runJsonEvents(
      textEvent(ESCAPED_JSON_REPORT_ACCEPT, "msg-a"),
      textEvent(ESCAPED_JSON_REPORT_ACCEPT, "msg-b"),
      textEvent("late", "msg-a"),
    ),
  ).rejects.toThrow("interleaved messages");
});

// Usefulness: verifies an unidentified split escaped accept throws as an exact one does (issue
// #2476).
test("opencode refuses an unidentified split escaped json accept", async () => {
  const middle = Math.floor(ESCAPED_JSON_REPORT_ACCEPT.length / 2);

  await expect(
    runJsonEvents(
      textEvent(ESCAPED_JSON_REPORT_ACCEPT.slice(0, middle)),
      textEvent(ESCAPED_JSON_REPORT_ACCEPT.slice(middle)),
    ),
  ).rejects.toThrow("spans unidentified parts");
});

// Usefulness: a trailing nonbreaking space must not hide an open accept record from the unidentified-parts guard.
test("opencode refuses an unidentified split json accept with no closing fence", async () => {
  for (const record of [JSON_REPORT_ACCEPT, ESCAPED_JSON_REPORT_ACCEPT]) {
    const open = record.replace(/\n```$/, "");
    const middle = Math.floor(open.length / 2);

    await expect(
      runJsonEvents(textEvent(open.slice(0, middle)), textEvent(`${open.slice(middle)}\n\u00a0`)),
    ).rejects.toThrow("spans unidentified parts");
  }
});

// Usefulness: verifies a json record split across the parts of one identified message joins and
// validates (ADR 0190, decision 7).
test("opencode joins a json record split across identified parts", async () => {
  const middle = Math.floor(JSON_REPORT_ACCEPT.length / 2);
  const response = await runJsonEvents(
    textEvent(JSON_REPORT_ACCEPT.slice(0, middle), "msg-1"),
    textEvent(JSON_REPORT_ACCEPT.slice(middle), "msg-1"),
  );
  expect(response).toBe(JSON_REPORT_ACCEPT);
});
