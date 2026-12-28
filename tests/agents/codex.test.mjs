import { expect, test, vi } from "vite-plus/test";
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultAgents } from "../../src/agents/index.mjs";
import { runCodex } from "../../src/agents/codex.mjs";
import { ExecError, exec } from "../../src/lib/exec.mjs";
import { runLoop } from "../../src/runtime.mjs";
import { removePath } from "../fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "../git-helpers.mjs";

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
import { parseReportRecord } from "../../src/lib/report-record.mjs";
import {
  parseFindings,
  parseMatches,
  parseMergedFindings,
  selectAuditMessage,
  validateMatches,
} from "../../src/batch/audit-prompts.mjs";

// `exec` is replaced by the cases. The turn directory removal is answered in this process, so no
// `turn-tmpdir-remove.mjs` child starts per turn.
vi.mock("../../src/lib/exec.mjs", async (importActual) => {
  const actual = await importActual();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return {
    ...actual,
    exec: vi.fn(),
    execBounded: turnTmpdirRemovalDouble(actual.execBounded),
  };
});

// Usefulness: verifies codex adapter sends exec, --json, and adds -c sandbox_mode="read-only" when readOnly is true on initial turn.
test("codex sends correct argv for initial turn with readOnly", async () => {
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: events,
    stderr: "",
  });

  const state = { kind: "codex", sessionId: null, model: "gpt-4o", effort: "low" };
  const response = await runCodex(state, "prompt text", {
    cwd: "/dir",
    readOnly: true,
  });

  expect(response).toBe("done");
  expect(state.sessionId).toBe("th-1");
  expect(exec).toHaveBeenCalledWith(
    "codex",
    [
      "exec",
      "-c",
      'sandbox_mode="read-only"',
      "--json",
      "-m",
      "gpt-4o",
      "-c",
      "model_reasoning_effort=low",
    ],
    {
      cwd: "/dir",
      input: "prompt text",
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
      env: expect.objectContaining({ TMPDIR: expect.any(String) }),
      treeEnd: true,
      turnEnd: true,
    },
  );
});

// Usefulness: verifies a non-object JSON line (issue #1123) is skipped, so the turn yields the same result as without it.
test("codex skips a non-object JSON line between valid events", async () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"th-1"}',
    "null",
    "42",
    '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
    '{"type":"turn.completed","usage":{"input_tokens":1}}',
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const response = await runCodex(state, "prompt text", { cwd: "/dir" });

  expect(response).toBe("done");
  expect(state.sessionId).toBe("th-1");
});

// Usefulness: verifies codex adapter resumes session and adds -c sandbox_mode="read-only" when readOnly is true on resume.
test("codex resumes session with readOnly", async () => {
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: "resumed ok" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: events,
    stderr: "",
  });

  const state = { kind: "codex", sessionId: "th-1", model: null, effort: null };
  const response = await runCodex(state, "resume prompt", {
    cwd: "/dir",
    readOnly: true,
  });

  expect(response).toBe("resumed ok");
  expect(exec).toHaveBeenCalledWith(
    "codex",
    ["exec", "resume", "th-1", "-c", 'sandbox_mode="read-only"', "--json", "-"],
    {
      cwd: "/dir",
      input: "resume prompt",
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
      env: expect.objectContaining({ TMPDIR: expect.any(String) }),
      treeEnd: true,
      turnEnd: true,
    },
  );
});

// Usefulness: verifies Codex turn-completed token counts reach transcript invocation events through state.usage.
test("codex maps turn-completed usage to the main loop", async () => {
  const events = [
    { type: "thread.started", thread_id: "th-2" },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 120,
        cached_input_tokens: 40,
        cache_write_input_tokens: 10,
        output_tokens: 30,
        reasoning_output_tokens: 20,
      },
    },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };

  await runCodex(state, "prompt", { cwd: "/dir" });

  expect(state.usage).toEqual({
    mainLoop: {
      input_tokens: 120,
      cached_input_tokens: 40,
      cache_write_input_tokens: 10,
      output_tokens: 30,
      reasoning_output_tokens: 20,
    },
  });
});

// Usefulness: verifies Codex turns without token events do not retain usage from a prior turn.
test("codex removes usage when no turn-completed usage exists", async () => {
  const events = [
    { type: "thread.started", thread_id: "th-3" },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = {
    kind: "codex",
    sessionId: null,
    model: null,
    effort: null,
    usage: { mainLoop: { input_tokens: 1 } },
  };

  await runCodex(state, "prompt", { cwd: "/dir" });

  expect(state).not.toHaveProperty("usage");
});

// Usefulness: verifies a failed first turn keeps the thread id that `thread.started` printed
// before the failure, so the next turn resumes it (issue #360).
test("codex keeps the thread id from a failed first turn", async () => {
  const stdout = [
    { type: "thread.started", thread_id: "th-failed" },
    { type: "turn.failed", error: { message: "boom" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await expect(runCodex(state, "p", { cwd: "/dir" })).rejects.toThrow("exited");
  expect(state.sessionId).toBe("th-failed");
});

// Usefulness: verifies a failed resumed turn never changes the stored id.
test("codex keeps the stored thread id when a resumed turn fails", async () => {
  const stdout = JSON.stringify({ type: "thread.started", thread_id: "th-other" });
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: "th-stored", model: null, effort: null };
  await expect(runCodex(state, "p", { cwd: "/dir" })).rejects.toThrow("exited");
  expect(state.sessionId).toBe("th-stored");
});

const MISSING =
  "Error: thread/resume: thread/resume failed: no rollout found for thread id gone (code -32600)";

const missingFailure = (overrides = {}) =>
  Object.assign(new Error("codex exited with code 1."), {
    exitCode: 1,
    stdout: "",
    stderr: MISSING,
    ...overrides,
  });

// Usefulness: verifies the exact Codex stderr for the requested thread marks the error (issue #360).
test.each([
  ["the bare line", MISSING],
  ["one LF", `${MISSING}\n`],
  ["one CRLF", `${MISSING}\r\n`],
])("codex flags a resume of a missing thread with %s", async (_name, stderr) => {
  vi.mocked(exec).mockRejectedValueOnce(missingFailure({ stderr }));

  const state = { kind: "codex", sessionId: "gone", model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.sessionMissing).toBe(true);
});

// Usefulness: verifies a failure that overlaps the missing-thread text is not marked, because a
// wrong mark reruns a real failure as a first turn and can repeat its edits (issue #360).
test.each([
  ["a first turn", null, {}],
  ["another thread id", "other", {}],
  ["a longer message", "gone", { stderr: `stream error: ${MISSING} retrying` }],
  [
    "an extra stderr line",
    "gone",
    {
      stderr: `Error: 429 Too Many Requests
${MISSING}`,
    },
  ],
  ["another error code", "gone", { stderr: MISSING.replace("-32600", "-32603") }],
  ["stdout events", "gone", { stdout: '{"type":"thread.started","thread_id":"gone"}' }],
  ["a timeout", "gone", { timedOut: true }],
  ["a cancel", "gone", { isCanceled: true }],
  ["a signal", "gone", { isTerminated: true }],
  ["another exit code", "gone", { exitCode: 2 }],
  ["leading spaces", "gone", { stderr: ` ${MISSING}` }],
  ["trailing spaces", "gone", { stderr: `${MISSING} ` }],
  ["trailing spaces before the line ending", "gone", { stderr: `${MISSING} \n` }],
  ["a leading blank line", "gone", { stderr: `\n${MISSING}` }],
  ["a trailing blank line", "gone", { stderr: `${MISSING}\n\n` }],
  ["two CRLF line endings", "gone", { stderr: `${MISSING}\r\n\r\n` }],
  ["a bare carriage return", "gone", { stderr: `${MISSING}\r` }],
  ["a tab", "gone", { stderr: `${MISSING}\t` }],
  ["whitespace on stdout", "gone", { stdout: "\n" }],
  ["a model error", "gone", { stderr: "The 'x' model is not supported" }],
])("codex does not flag %s", async (_name, sessionId, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(missingFailure(overrides));

  const state = { kind: "codex", sessionId, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.sessionMissing).toBeUndefined();
  if (sessionId) expect(state.sessionId).toBe(sessionId);
});

// Usefulness: verifies a first turn that reports a thread and then fails response validation keeps
// the thread id, as issue #360 requires of every adapter error path.
test("codex keeps the thread id when a first turn fails response validation", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: '{"type":"thread.started","thread_id":"th-validated"}',
    stderr: "",
  });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await expect(runCodex(state, "p", { cwd: "/dir" })).rejects.toThrow("agent message");
  expect(state.sessionId).toBe("th-validated");
});

// Usefulness: verifies a successful result whose session id is truthy but not a string, such as a
// number or an object, fails the turn with a clear error instead of returning success with no
// stored id. A first turn keeps no id, and a resumed turn keeps its stored id (issue #360).
test.each([
  ["a number", 42],
  ["an object", { id: "x" }],
])("codex rejects %s as the reported session id", async (_name, id) => {
  const stdout = [
    { type: "thread.started", thread_id: id },
    { type: "item.completed", item: { type: "agent_message", text: "ok" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const first = { kind: "codex", sessionId: null, model: null, effort: null };
  await expect(runCodex(first, "p", { cwd: "/dir" })).rejects.toThrow(
    "Codex did not return a thread ID.",
  );
  expect(first.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const resumed = { kind: "codex", sessionId: "stored", model: null, effort: null };
  await expect(runCodex(resumed, "p", { cwd: "/dir" })).rejects.toThrow(
    "Codex did not return a thread ID.",
  );
  expect(resumed.sessionId).toBe("stored");
});

// Usefulness: verifies the adapter selects the id from the first thread.started event (an empty id fails), then validates
// that selected id, so a later valid id never rescues an invalid or mismatched selected one. A
// resumed turn keeps its stored id on every failure (issue #360).
test.each([
  ["invalid then valid, first turn", [42, "good"], null, "ERR_ID"],
  ["empty then valid, first turn", ["", "good"], null, "ERR_ID"],
  ["valid then different valid, first turn", ["a", "b"], null, "a"],
  ["invalid then stored, resumed turn", [42, "stored"], "stored", "ERR_ID"],
  ["different then stored, resumed turn", ["other", "stored"], "stored", "ERR_MISMATCH"],
  ["stored then different, resumed turn", ["stored", "other"], "stored", "stored"],
  ["empty then stored, resumed turn", ["", "stored"], "stored", "ERR_ID"],
])("codex selects then validates the id: %s", async (_name, ids, requested, expected) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      ...ids.map((id) => ({ type: "thread.started", thread_id: id })),
      { type: "item.completed", item: { type: "agent_message", text: "ok" } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
    stderr: "",
  });
  const state = { kind: "codex", sessionId: requested, model: null, effort: null };
  const call = runCodex(state, "p", { cwd: "/dir" });

  if (expected === "ERR_ID" || expected === "ERR_MISMATCH") {
    await expect(call).rejects.toThrow(
      expected === "ERR_ID"
        ? "Codex did not return a thread ID."
        : "Codex did not resume the expected thread.",
    );
    expect(state.sessionId).toBe(requested);
  } else {
    await expect(call).resolves.toBe("ok");
    expect(state.sessionId).toBe(expected);
  }
});

const BLOCK =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "done.",
    why: "tests pass.",
    blockers: "none",
    checks: "pnpm test, passed.",
    verdict: "accept",
  }) +
  "\n```";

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

async function runCodexAudit(messages, parse = parseFindings) {
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    ...messages.map((text) => ({
      type: "item.completed",
      item: { type: "agent_message", text },
    })),
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });
  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir", separateMessages: true });
  return selectAuditMessage(state.assistantMessages, parse);
}

// Usefulness: verifies a codex audit turn selects the last message that parses as findings, so commentary before an unfenced findings document does not hide it.
test("codex audit turn parses findings from the final unfenced document", async () => {
  const response = await runCodexAudit(["Looking at the revision now.", findingsDocument(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies a codex audit turn selects the last message that parses as findings, so later valid findings win over an earlier empty findings document.
test("codex audit turn parses later findings over an earlier empty document", async () => {
  const response = await runCodexAudit([fencedFindings(0), fencedFindings(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies a codex audit turn selects the last message that parses as findings, so fenced findings survive a late acknowledgment.
test("codex audit turn parses findings before a late acknowledgment", async () => {
  const response = await runCodexAudit([fencedFindings(1), "Noted the late event."]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});
// Usefulness: verifies a codex audit turn selects the last message that parses as findings, so a Conclusion line inside a finding body does not act as a report label.
test("codex audit turn parses findings whose body holds a Conclusion line before a late acknowledgment", async () => {
  const doc = JSON.stringify({
    findings: [
      { title: "reload", body: "Conclusion: reload loses a stored setting.", evidence: "e" },
    ],
  });
  const response = await runCodexAudit(["```json\n" + doc + "\n```", "Noted the late event."]);
  expect(parseFindings(response)).toEqual([
    {
      title: "reload",
      body: "Conclusion: reload loses a stored setting.",
      evidence: "e",
      existingIssue: null,
    },
  ]);
});

// Usefulness: verifies a codex audit turn with no findings document in any message selects the final message, so the audit parser rejects the reply as before.
test("codex audit turn rejects a reply with no findings document in any message", async () => {
  const response = await runCodexAudit(["Working on it.", "No findings document here."]);
  expect(parseFindings(response)).toBeNull();
});
// Usefulness: verifies a codex match phase selects the last message that parses as a match document, so a match document survives a late acknowledgment.
test("codex match phase parses a match document before a late acknowledgment", async () => {
  const doc = JSON.stringify({ matches: [{ id: 0, existingIssue: 7 }] });
  const response = await runCodexAudit(
    ["```json\n" + doc + "\n```", "Noted the late event."],
    parseMatches,
  );
  expect(parseMatches(response)).toEqual([{ id: 0, existingIssue: 7 }]);
});

// Usefulness: verifies a codex merge phase selects the last message that parses as a valid merge document with sources, so it survives a plain findings recap.
test("codex merge phase parses a merge document before a findings recap", async () => {
  const doc = JSON.stringify({
    findings: [{ title: "t", body: "b", evidence: "e", sources: [0] }],
  });
  const response = await runCodexAudit(
    ["```json\n" + doc + "\n```", fencedFindings(1)],
    parseMergedFindings,
  );
  expect(parseMergedFindings(response)).toEqual([
    { sources: [0], title: "t", body: "b", evidence: "e", existingIssue: null },
  ]);
});

// Usefulness: verifies a codex match phase with no match document in any message falls back to the final message, so validation refuses the reply as before.
test("codex match phase refuses a reply with no match document in any message", async () => {
  const response = await runCodexAudit(["Working on it.", "No match document here."], parseMatches);
  expect(validateMatches(parseMatches(response), [0], [7])).toBeNull();
});

// Usefulness: verifies a late agent message with no closing block does not replace the earlier block of the turn (issue #449).
test("codex returns the earlier closing block when the last message holds none", async () => {
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: `Work done.\n${BLOCK}` } },
    { type: "item.completed", item: { type: "agent_message", text: "Noted the late event." } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const response = await runCodex(state, "p", { cwd: "/dir" });

  expect(response).toBe(`Work done.\n${BLOCK}`);
});

// Usefulness: verifies a final malformed reject block wins over an earlier accept, so the parent sees it as raw and never an accept (issue #449).
test("codex keeps a final unparseable reject block over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const reject = '```agent-loop-report\n{"conclusion":"no","verdict":"reject"}';
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: accept } },
    { type: "item.completed", item: { type: "agent_message", text: reject } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const response = await runCodex(state, "p", { cwd: "/dir" });

  expect(response).toBe(reject);
  expect(parseReportRecord(response, { reviewer: true }).report).toBeNull();
  expect(parseReportRecord(response, { reviewer: true }).verdict).not.toBe("accept");
});

// Usefulness: verifies a final spaceless numbered report that the parser cannot read still wins over an earlier accept and surfaces as raw (issue #449).
test("codex keeps a final spaceless numbered report over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const numbered = "```agent-loop-report\n{not json}\n```";
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: accept } },
    { type: "item.completed", item: { type: "agent_message", text: numbered } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const response = await runCodex(state, "p", { cwd: "/dir" });

  expect(response).toBe(numbered);
  expect(parseReportRecord(response, { reviewer: true }).verdict).not.toBe("accept");
});

// Usefulness: verifies a final report whose labels follow letters in list items still wins over an earlier accept and surfaces as raw (issue #449).
test("codex keeps a final letter-prefixed list report over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const lettered =
    '```agent-loop-report\n{"conclusion":"ok.","why":"w.","blockers":"none","verdict":"accept","extra":"x"}\n```';
  const events = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { type: "agent_message", text: accept } },
    { type: "item.completed", item: { type: "agent_message", text: lettered } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout: events, stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const response = await runCodex(state, "p", { cwd: "/dir" });

  expect(response).toBe(lettered);
  expect(parseReportRecord(response, { reviewer: true }).verdict).toBeNull();
});

// Usefulness: verifies the reviewer-only sandbox input gives a Codex turn the workspace-write
// sandbox with network access set off explicitly, so a user config that turns it on cannot widen
// the turn (issue #421). A readOnly turn with no sandbox input keeps read-only (tests above).
test.each([
  ["initial", null, ["exec"]],
  ["resume", "th-1", ["exec", "resume", "th-1"]],
])("codex %s turn with the workspace-write sandbox input", async (_name, sessionId, head) => {
  vi.mocked(exec).mockClear();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      { type: "thread.started", thread_id: "th-1" },
      { type: "item.completed", item: { type: "agent_message", text: "ok" } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
    stderr: "",
  });

  const state = { kind: "codex", sessionId, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir", readOnly: true, sandbox: "workspace-write" });

  expect(vi.mocked(exec).mock.calls[0][1]).toEqual([
    ...head,
    "-c",
    'sandbox_mode="workspace-write"',
    "-c",
    "sandbox_workspace_write.network_access=false",
    "--json",
    ...(sessionId ? ["-"] : []),
  ]);
});

// Usefulness: verifies the reviewer sandbox input "none" runs the Codex turn with no sandbox and with
// the app connectors off, in the same `-c` form on new and resumed sessions (ADR 0038, issue #496),
// and that an explicit "read-only" input keeps the present read-only invocation. Both are cheap to
// break and none is covered above.
test.each([
  ["initial", null, ["exec"]],
  ["resume", "th-1", ["exec", "resume", "th-1"]],
])(
  "codex %s turn passes the sandbox mode of the reviewer input",
  async (_name, sessionId, head) => {
    const run = async (sandbox) => {
      vi.mocked(exec).mockClear();
      vi.mocked(exec).mockResolvedValueOnce({
        stdout: [
          { type: "thread.started", thread_id: "th-1" },
          { type: "item.completed", item: { type: "agent_message", text: "ok" } },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n"),
        stderr: "",
      });
      const state = { kind: "codex", sessionId, model: null, effort: null };
      await runCodex(state, "p", { cwd: "/dir", readOnly: true, sandbox });
      return vi.mocked(exec).mock.calls[0][1];
    };
    const tail = ["--json", ...(sessionId ? ["-"] : [])];

    expect(await run("none")).toEqual([
      ...head,
      "-c",
      'sandbox_mode="danger-full-access"',
      "-c",
      "features.apps=false",
      ...tail,
    ]);
    expect(await run("read-only")).toEqual([...head, "-c", 'sandbox_mode="read-only"', ...tail]);
  },
);

const CAPACITY = "Selected model is at capacity. Please try a different model.";

const capacityStdout = (overrides = {}) =>
  [
    { type: "thread.started", thread_id: "th-cap" },
    { type: "error", message: CAPACITY },
    { type: "turn.failed", error: { message: CAPACITY } },
  ]
    .map((event) => JSON.stringify({ ...event, ...overrides }))
    .join("\n");

// Usefulness: verifies requirement "a Codex model capacity failure is marked transient" (issue #1012), so a parent retries without parsing the error text; the thread id of the failed turn is still kept.
test.each([
  ["both events", capacityStdout()],
  [
    "the turn.failed event alone",
    JSON.stringify({ type: "turn.failed", error: { message: CAPACITY } }),
  ],
  ["the error event alone", JSON.stringify({ type: "error", message: CAPACITY })],
])("codex marks a capacity failure transient from %s", async (_name, stdout) => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies a failure that is not the capacity reply stays unmarked, because a wrong mark makes a parent retry a real reviewer fault.
test.each([
  [
    "another turn.failed message",
    JSON.stringify({ type: "turn.failed", error: { message: "The 'x' model is not supported" } }),
    {},
  ],
  [
    "the capacity text in an agent message",
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: CAPACITY } }),
    {},
  ],
  ["a timeout", capacityStdout(), { timedOut: true }],
  ["a cancel", capacityStdout(), { isCanceled: true }],
  ["a signal", capacityStdout(), { isTerminated: true }],
  ["no events", "", {}],
])("codex does not mark %s transient", async (_name, stdout, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), {
      exitCode: 1,
      stdout,
      stderr: "",
      ...overrides,
    }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.transient).toBeUndefined();
});

const SAFETY_REFUSAL =
  "This content was flagged for possible cybersecurity risk. Please try a different request.";

// Usefulness: verifies requirement "a Codex provider safety refusal carries its own class" (issue #2056), so a parent asks about a reworded prompt instead of resending the same one; the thread id of the failed turn is still kept.
test.each([
  [
    "both events",
    [
      { type: "error", message: SAFETY_REFUSAL },
      { type: "turn.failed", error: { message: SAFETY_REFUSAL } },
    ],
  ],
  ["the turn.failed event alone", [{ type: "turn.failed", error: { message: SAFETY_REFUSAL } }]],
  ["the error event alone", [{ type: "error", message: SAFETY_REFUSAL }]],
])("codex marks a provider safety refusal from %s", async (_name, events) => {
  const stdout = [{ type: "thread.started", thread_id: "th-safety" }, ...events]
    .map((event) => JSON.stringify(event))
    .join("\n");
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusal).toBe("provider-safety");
  expect(caught.transient).toBeUndefined();
  expect(state.sessionId).toBe("th-safety");
});

// Usefulness: verifies a capacity failure and a generic failure carry no safety class (issue #2056), so the new mark never changes their envelopes.
test.each([
  ["capacity", capacityStdout(), "capacity"],
  [
    "a generic failure",
    JSON.stringify({ type: "turn.failed", error: { message: "Authentication failed" } }),
    undefined,
  ],
])("codex keeps %s unchanged by the safety class", async (_name, stdout, transient) => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusal).toBeUndefined();
  expect(caught.transient).toBe(transient);
});

// Usefulness: verifies requirement "only a turn whose terminal failure is the capacity reply is marked transient" (issue #1012): an earlier capacity event followed by another terminal cause must not make a parent retry a real fault.
test.each([
  [
    "an error event then a turn.failed with another cause",
    [
      { type: "error", message: CAPACITY },
      { type: "turn.failed", error: { message: "Authentication failed" } },
    ],
  ],
  [
    "a capacity turn.failed then a later error with another cause",
    [
      { type: "turn.failed", error: { message: CAPACITY } },
      { type: "error", message: "Authentication failed" },
    ],
  ],
])("codex does not mark a capacity event that %s", async (_name, events) => {
  const stdout = events.map((event) => JSON.stringify(event)).join("\n");
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.transient).toBeUndefined();
});

const MODEL_REFUSAL =
  "The 'gpt-6.1' model is not supported when using Codex with a ChatGPT account.";

// Usefulness: verifies #1565 — the adapter names the refused model on the error, so the parent can
// run role set-model without reading the error text, and the refusal is not marked transient.
test("codex names the refused model on a model refusal", async () => {
  const stdout = [
    { type: "thread.started", thread_id: "th-refused" },
    { type: "error", message: MODEL_REFUSAL },
    { type: "turn.failed", error: { message: MODEL_REFUSAL } },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = { kind: "codex", sessionId: null, model: "gpt-6.1", effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBe("gpt-6.1");
  expect(caught.transient).toBeUndefined();
  expect(state.sessionId).toBe("th-refused");
});

// Usefulness: verifies #1565 — only the terminal failure message marks a refusal; another cause,
// a message that only quotes the refusal, and a timeout stay unmarked, so no other first-turn
// failure is treated as a model refusal.
test.each([
  [
    "another cause",
    JSON.stringify({ type: "turn.failed", error: { message: "Authentication failed" } }),
    {},
  ],
  [
    "the refusal text in an agent message",
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: MODEL_REFUSAL },
    }),
    {},
  ],
  [
    "a timeout",
    JSON.stringify({ type: "turn.failed", error: { message: MODEL_REFUSAL } }),
    { timedOut: true },
  ],
])("codex does not mark %s as a model refusal", async (_name, stdout, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("codex exited with code 1."), {
      exitCode: 1,
      stdout,
      stderr: "",
      ...overrides,
    }),
  );

  const state = { kind: "codex", sessionId: null, model: "gpt-6.1", effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
});

const AGGREGATED_SENTINEL = "AGGREGATED-OUTPUT-SENTINEL";

const largeStream = (events) =>
  [
    { type: "thread.started", thread_id: "th-bounded" },
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        aggregated_output: AGGREGATED_SENTINEL + "x".repeat(100_000),
      },
    },
    ...events,
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

// The real `exec` error message carries the whole stream after the cause.
const streamFailure = (stdout, overrides = {}) =>
  new ExecError(`codex exited with code 1.\n\n${stdout}`, {
    command: "codex",
    exitCode: 1,
    stdout,
    stderr: "",
    ...overrides,
  });

// Usefulness: verifies requirement "a non-zero exit with a large JSONL stream gives a bounded error
// that names the last failure message" (issue #1353). A failed turn therefore cannot put the stream
// in the envelope.
test("codex bounds a failed turn error and names the last failure message", async () => {
  const stdout = largeStream([
    { type: "turn.failed", error: { message: "The 'x' model is not supported" } },
  ]);
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.message).toContain("The 'x' model is not supported");
  expect(caught.message).toContain(`${Buffer.byteLength(stdout)} stdout bytes`);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies the last failure message is itself bounded (issue #1353), because a provider
// message can hold command output too.
test("codex bounds a large last failure message", async () => {
  const stdout = largeStream([{ type: "error", message: `failure detail ${"x".repeat(5000)}` }]);
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  const detail = caught.message.match(/^codex exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];
  expect(detail).toHaveLength(500);
  expect(caught.message).toContain("failure detail");
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies requirement "a capacity failure still carries transient capacity" while the
// error text is bounded. The #1012 behavior therefore does not depend on the reported text.
test("codex keeps the capacity mark on a bounded failure", async () => {
  const stdout = largeStream([
    { type: "error", message: CAPACITY },
    { type: "turn.failed", error: { message: CAPACITY } },
  ]);
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
  expect(caught.message).toContain(CAPACITY);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies requirement "the error holds no aggregated_output text" (issue #1353).
// Content that a turn read therefore cannot reach the envelope or the state file.
test("codex keeps command output out of a failed turn error", async () => {
  const stdout = largeStream([
    { type: "turn.failed", error: { message: "The 'x' model is not supported" } },
  ]);
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.message).not.toContain(AGGREGATED_SENTINEL);
});

// Usefulness: verifies requirement "a stream with no error or turn.failed event still gives a
// bounded error" (issue #1353). An unfamiliar failure therefore never leaks the stream.
test("codex bounds an error when the stream names no failure event", async () => {
  const stdout = largeStream([]);
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(AGGREGATED_SENTINEL);
});

// Usefulness: verifies a Codex context-window failure maps to the context-limit error kind.
test.each([
  ["context window exceeded", "context window exceeded"],
  [
    "context_length_exceeded",
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
  ],
])("codex marks a terminal %s failure as context-limit", async (_name, message) => {
  const stdout = [
    { type: "thread.started", thread_id: "th-cl" },
    { type: "error", message },
    { type: "turn.failed", error: { message } },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  vi.mocked(exec).mockRejectedValueOnce(streamFailure(stdout));

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  const caught = await runCodex(state, "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.errorKind).toBe("context-limit");
});
const OK_EVENTS_AT = (threadId) =>
  [
    { type: "thread.started", thread_id: threadId },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

const rolloutFile = (threadId, extra = "") =>
  join(
    process.env.CODEX_HOME,
    "sessions",
    "2026",
    "12",
    "28",
    `rollout-2026-12-28T00-00-00-${threadId}${extra}.jsonl`,
  );

async function writeRollout(path, lines) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, lines.map((line) => JSON.stringify(line) + "\n").join(""));
}

// Usefulness: a compacted record written during the turn sets the compaction signal.
test("codex detects a compacted rollout record from this turn", async () => {
  const id = "th-compact";
  vi.mocked(exec).mockImplementationOnce(async () => {
    await writeRollout(rolloutFile(id), [
      { type: "session_meta", timestamp: new Date().toISOString() },
      { type: "compacted", timestamp: new Date().toISOString() },
    ]);
    return { stdout: OK_EVENTS_AT(id), stderr: "" };
  });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir" });

  expect(state.sessionId).toBe(id);
  expect(state.conversationCompacted).toBe(true);
});

// Usefulness: an old compacted record of a resumed thread does not count again.
test("codex ignores a compacted rollout record from an earlier turn", async () => {
  const id = "th-old-record";
  const path = rolloutFile(id);
  await writeRollout(path, [
    { type: "session_meta", timestamp: "2000-01-01T00:00:00.000Z" },
    { type: "compacted", timestamp: "2000-01-01T00:00:01.000Z" },
  ]);
  vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });

  const state = { kind: "codex", sessionId: id, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir" });

  expect(state.conversationCompacted).toBeUndefined();
});

// Usefulness: a compacted record in another thread's rollout file does not count for the role.
test("codex ignores a compacted record in a subagent rollout file", async () => {
  const id = "th-role-file";
  const sub = "th-subagent-file";
  await writeRollout(rolloutFile(id), [{ type: "session_meta" }]);
  await writeRollout(rolloutFile(sub), [
    { type: "compacted", timestamp: new Date().toISOString() },
  ]);
  vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir" });

  expect(state.conversationCompacted).toBeUndefined();
});

// Usefulness: a missing rollout file logs one warning for the run and never fails a turn.
test("codex logs one warning when the rollout file is missing across turns", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = "th-no-file";
    vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });
    vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });
    const state = { kind: "codex", sessionId: null, model: null, effort: null };
    const runWarningLatch = { warned: false };
    await expect(runCodex(state, "p", { cwd: "/dir", runWarningLatch })).resolves.toBe("done");
    await expect(runCodex(state, "p", { cwd: "/dir", runWarningLatch })).resolves.toBe("done");
    const warnings = warn.mock.calls.filter(([line]) => String(line).includes("rollout file"));
    expect(warnings).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: an unreadable rollout path logs one warning for the run and counts as no compaction.
test("codex logs one warning when the rollout path is not a readable file", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const id = "th-unreadable";
    const path = rolloutFile(id);
    await mkdir(path, { recursive: true });
    vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });
    vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });
    const state = { kind: "codex", sessionId: null, model: null, effort: null };
    const runWarningLatch = { warned: false };
    await expect(runCodex(state, "p", { cwd: "/dir", runWarningLatch })).resolves.toBe("done");
    await expect(runCodex(state, "p", { cwd: "/dir", runWarningLatch })).resolves.toBe("done");
    const warnings = warn.mock.calls.filter(([line]) => String(line).includes("rollout file"));
    expect(warnings).toHaveLength(1);
    expect(state.conversationCompacted).toBeUndefined();
    // The failed check is not a proof that the conversation was kept (issue #2720).
    expect(state.compactionUnknown).toBe(true);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: verifies #2720: a found rollout file whose read fails leaves the compaction check
// unproven, apart from the missing-file path. Windows and root ignore the file mode.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "codex marks the compaction check unknown when the rollout read fails",
  async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const id = "th-denied";
      const path = rolloutFile(id);
      vi.mocked(exec).mockImplementationOnce(async () => {
        await writeRollout(path, [{ type: "session_meta" }]);
        await chmod(path, 0o000);
        return { stdout: OK_EVENTS_AT(id), stderr: "" };
      });
      const state = { kind: "codex", sessionId: null, model: null, effort: null };
      await runCodex(state, "p", { cwd: "/dir" });
      expect(state.compactionUnknown).toBe(true);
    } finally {
      warn.mockRestore();
    }
  },
);

// Usefulness: verifies #2720: a rollout that the turn did not extend proves nothing, so the check is
// unknown and not "no compaction".
test("codex marks the compaction check unknown when the turn adds no rollout record", async () => {
  const id = "th-unchanged";
  await writeRollout(rolloutFile(id), [
    { type: "session_meta", timestamp: "2000-01-01T00:00:00.000Z" },
  ]);
  vi.mocked(exec).mockResolvedValueOnce({ stdout: OK_EVENTS_AT(id), stderr: "" });

  const state = { kind: "codex", sessionId: id, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir" });

  expect(state.compactionUnknown).toBe(true);
  expect(state.conversationCompacted).toBeUndefined();
});

// Usefulness: verifies #2720: a turn record without the completion record of the turn can stop
// before the compaction record, so the check is unknown.
test("codex marks the compaction check unknown when the turn has no completion record", async () => {
  const id = "th-open";
  vi.mocked(exec).mockImplementationOnce(async () => {
    await writeRollout(rolloutFile(id), [
      {
        type: "event_msg",
        timestamp: "2000-01-01T00:00:00.000Z",
        payload: { type: "task_complete" },
      },
      { type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started" } },
    ]);
    return { stdout: OK_EVENTS_AT(id), stderr: "" };
  });

  const state = { kind: "codex", sessionId: id, model: null, effort: null };
  await runCodex(state, "p", { cwd: "/dir" });

  expect(state.compactionUnknown).toBe(true);
});

// Usefulness: verifies #2720: a cut-short last line can be the compaction record, so the check is
// unknown. A complete turn of the same thread stays checked.
test("codex marks the compaction check unknown when a turn record is cut short", async () => {
  const id = "th-cut";
  const record = () => ({
    type: "event_msg",
    timestamp: new Date().toISOString(),
    payload: { type: "task_complete" },
  });
  const turn = (tail) => async () => {
    await mkdir(join(rolloutFile(id), ".."), { recursive: true });
    await appendFile(rolloutFile(id), JSON.stringify(record()) + "\n" + tail);
    return { stdout: OK_EVENTS_AT(id), stderr: "" };
  };
  const state = { kind: "codex", sessionId: null, model: null, effort: null };

  vi.mocked(exec).mockImplementationOnce(turn(""));
  await runCodex(state, "p", { cwd: "/dir" });
  expect(state.compactionUnknown).toBeUndefined();

  vi.mocked(exec).mockImplementationOnce(turn('{"type":"compac'));
  await runCodex(state, "p", { cwd: "/dir" });
  expect(state.compactionUnknown).toBe(true);
});

// Usefulness: a malformed rollout line is skipped and a later compacted line still counts.
test("codex skips a malformed rollout line and still detects compaction", async () => {
  const id = "th-malformed";
  vi.mocked(exec).mockImplementationOnce(async () => {
    const path = rolloutFile(id);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(
      path,
      "not json\n" +
        JSON.stringify({ type: "compacted", timestamp: new Date().toISOString() }) +
        "\n",
    );
    return { stdout: OK_EVENTS_AT(id), stderr: "" };
  });

  const state = { kind: "codex", sessionId: null, model: null, effort: null };
  await expect(runCodex(state, "p", { cwd: "/dir" })).resolves.toBe("done");

  expect(state.conversationCompacted).toBe(true);
});
// Usefulness: one Codex warning covers all roles in a headless run, with no per-role warning field.
test("two codex roles in one headless run log one rollout warning", async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    let orchestratorCalls = 0;
    const summary = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const report = JSON.stringify({
      conclusion: "done",
      why: "ok",
      blockers: "none",
    });
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementation(async (_command, _args, options) => {
      const isOrchestrator = options?.role === "orchestrator";
      let message;
      let id;
      if (isOrchestrator) {
        orchestratorCalls += 1;
        id = "th-orch";
        message =
          orchestratorCalls === 1
            ? JSON.stringify({ action: "run_worker", prompt: "do the work" })
            : summary;
      } else {
        id = "th-work";
        message = "```agent-loop-report\n" + report + "\n```";
      }
      const stdout = [
        { type: "thread.started", thread_id: id },
        { type: "item.completed", item: { type: "agent_message", text: message } },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n");
      return { stdout, stderr: "" };
    });
    const roles = {
      orchestrator: { kind: "codex", sessionId: null },
      worker: { kind: "codex", sessionId: null },
      reviewer: { kind: "codex", sessionId: null },
    };
    const result = await runLoop({
      task: "Task A",
      cwd: repo,
      maxSteps: 3,
      timeout: 11,
      roles,
      agents: { codex: defaultAgents.codex },
    });
    expect(result.exitCode).toBe(0);
    const warnings = warn.mock.calls.filter(([line]) => String(line).includes("rollout file"));
    expect(warnings).toHaveLength(1);
    expect(roles.orchestrator.codexRolloutWarning).toBeUndefined();
    expect(roles.worker.codexRolloutWarning).toBeUndefined();
  } finally {
    warn.mockRestore();
    gitDouble.answer = null;
    vi.mocked(exec).mockReset();
    await removePath(repo);
  }
});

// Usefulness: a rollout warning does not fire when the CLI never started or the resume hit a missing session.
test("codex logs no rollout warning for a spawn failure or a missing session", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.mocked(exec).mockRejectedValueOnce(
      Object.assign(new Error("spawn failed"), {
        name: "ExecError",
        exitCode: null,
        stdout: "",
        stderr: "",
      }),
    );
    const spawned = { kind: "codex", sessionId: "th-spawn", model: null, effort: null };
    await runCodex(spawned, "p", { cwd: "/dir" }).catch(() => {});
    vi.mocked(exec).mockRejectedValueOnce(
      Object.assign(new Error("missing"), {
        name: "ExecError",
        exitCode: 1,
        stdout: "",
        stderr:
          "Error: thread/resume: thread/resume failed: no rollout found for thread id th-miss (code -32600)\n",
        timedOut: false,
        isCanceled: false,
        isTerminated: false,
      }),
    );
    const missing = { kind: "codex", sessionId: "th-miss", model: null, effort: null };
    await runCodex(missing, "p", { cwd: "/dir" }).catch(() => {});
    const warnings = warn.mock.calls.filter(([line]) => String(line).includes("rollout file"));
    expect(warnings).toHaveLength(0);
  } finally {
    warn.mockRestore();
  }
});
// Usefulness: a non-Error rejection with the missing-session shape reaches the caller unchanged.
test("codex rethrows a non-Error missing-session rejection unchanged", async () => {
  const id = "th-non-error-missing";
  const value = {
    exitCode: 1,
    stdout: "",
    stderr: `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)\n`,
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  };
  vi.mocked(exec).mockRejectedValueOnce(value);
  const state = { kind: "codex", sessionId: id, model: null, effort: null };
  const caught = await runCodex(state, "p", {
    cwd: "/dir",
    runWarningLatch: { warned: false },
  }).catch((err) => err);
  expect(caught).toBe(value);
  expect(Object.hasOwn(value, "sessionMissing")).toBe(false);
  expect(state.sessionId).toBe(id);
});
