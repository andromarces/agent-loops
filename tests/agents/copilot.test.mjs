import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { runCopilot } from "../../src/agents/copilot.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { parseReportRecord } from "../../src/lib/report-record.mjs";
import {
  parseFindings,
  parseMatches,
  parseMergedFindings,
  selectAuditMessage,
  validateMatches,
} from "../../src/batch/audit-prompts.mjs";
import { verifyResolvedModels } from "../../src/lib/continuation.mjs";
import { runChild } from "../../src/child-turn.mjs";
import { cleanRepoGit } from "../git-helpers.mjs";

// `exec` is replaced. The work tree read after a worker turn runs `git` through `execBounded`,
// which answers a clean repository so the tests start no process and the read succeeds. The turn
// directory removal is answered in this process, so no `turn-tmpdir-remove.mjs` child starts.
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return {
    ...actual,
    exec: vi.fn(),
    execBounded: turnTmpdirRemovalDouble((command, args, options) =>
      command === "git"
        ? cleanRepoGit(command, args, { ...options, cwd: tmpdir() })
        : actual.execBounded(command, args, options),
    ),
  };
});

// Usefulness: verifies Copilot requests JSON output and reads the assistant message from the stream.
test("copilot sends --output-format json and returns assistant text", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"copilot response"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = {
    kind: "copilot",
    sessionId: "copilot-sess-1",
    model: "claude-3-7-sonnet",
    effort: "high",
  };
  const response = await runCopilot(state, "copilot prompt", {
    cwd: "/dir",
    readOnly: true,
  });

  expect(response).toBe("copilot response");
  expect(exec).toHaveBeenCalledWith(
    "copilot",
    [
      "--session-id",
      "copilot-sess-1",
      "-s",
      "--no-ask-user",
      "--output-format",
      "json",
      "--deny-tool",
      "write",
      "--model",
      "claude-3-7-sonnet",
      "--reasoning-effort",
      "high",
    ],
    {
      cwd: "/dir",
      input: "copilot prompt",
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
    },
  );
});

// Usefulness: verifies a non-object JSON line (issue #1123) is skipped, so the turn yields the same result as without it.
test("copilot skips a non-object JSON line between valid events", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"copilot response"}}',
      "null",
      "42",
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const response = await runCopilot(state, "copilot prompt", { cwd: "/dir" });

  expect(response).toBe("copilot response");
});

// Usefulness: verifies a resumed Copilot worker turn reads response text from JSONL events and
// passes --allow-all with no --allow-tool rule (ADR 0316).
test("copilot reads response text from JSONL events", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"session.mcp_server_status_changed","data":{"serverName":"github","status":"connected"}}',
      '{"type":"assistant.message","data":{"content":"Hello from Copilot"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0,"usage":{"premiumRequests":1}}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const response = await runCopilot(state, "copilot prompt 3", {
    cwd: "/dir",
    readOnly: false,
  });

  expect(response).toBe("Hello from Copilot");
  expect(state.usage).toEqual({ mainLoop: { premiumRequests: 1 } });
  expect(exec).toHaveBeenCalledWith(
    "copilot",
    [
      "--session-id",
      "copilot-sess-1",
      "-s",
      "--no-ask-user",
      "--output-format",
      "json",
      "--allow-all",
    ],
    {
      cwd: "/dir",
      input: "copilot prompt 3",
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
    },
  );
});

// Usefulness: verifies a resumed Copilot session cannot silently switch to a different session.
test("copilot rejects a changed session id", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"Wrong session"}}',
      '{"type":"result","sessionId":"copilot-sess-2","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  await expect(
    runCopilot(state, "copilot prompt with wrong session", {
      cwd: "/dir",
      readOnly: false,
    }),
  ).rejects.toThrow(
    "Copilot did not resume the expected session.\nExpected: copilot-sess-1\nReceived: copilot-sess-2",
  );
});

// Usefulness: verifies usage from a failed Copilot JSONL result reaches the caller before the error is rethrown.
test("copilot maps usage from a failed JSONL result", async () => {
  const error = new Error("Copilot failed");
  error.stdout = [
    '{"type":"assistant.message","data":{"content":"Partial response"}}',
    '{"type":"result","sessionId":"copilot-sess-1","exitCode":1,"usage":{"premiumRequests":2}}',
  ].join("\n");
  vi.mocked(exec).mockRejectedValueOnce(error);

  const state = {
    kind: "copilot",
    sessionId: "copilot-sess-1",
    model: null,
    effort: null,
    usage: { stale: 1 },
  };

  await expect(
    runCopilot(state, "copilot failed prompt", {
      cwd: "/dir",
      readOnly: false,
    }),
  ).rejects.toBe(error);
  expect(state.usage).toEqual({ mainLoop: { premiumRequests: 2 } });
});

// Usefulness: verifies the adapter keeps the empty-stream failure when JSONL output contains no text event.
test("copilot throws when the JSONL stream is empty", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  await expect(
    runCopilot(state, "copilot prompt 4", {
      cwd: "/dir",
      readOnly: false,
    }),
  ).rejects.toThrow("Copilot did not return response text.");
});

// Usefulness: verifies a successful stream without a result session id fails instead of preserving an unverified session.
test("copilot throws when the JSONL stream has no result session id", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: '{"type":"assistant.message","data":{"content":"Response without session"}}',
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  await expect(
    runCopilot(state, "copilot prompt without result", {
      cwd: "/dir",
      readOnly: false,
    }),
  ).rejects.toThrow("Copilot did not return a session ID.");
});

// Usefulness: verifies a JSONL result without usage data leaves no stale usage behind.
test("copilot leaves usage unset when the stream reports no usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"No usage here"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = {
    kind: "copilot",
    sessionId: "copilot-sess-1",
    model: null,
    effort: null,
    usage: { stale: 1 },
  };

  const response = await runCopilot(state, "copilot prompt 5", {
    cwd: "/dir",
    readOnly: false,
  });

  expect(response).toBe("No usage here");
  expect(state.usage).toBeUndefined();
});

// Usefulness: verifies a first Copilot worker turn initializes a new session, accepts the returned
// session id, and passes --allow-all with no --allow-tool rule (ADR 0316).
test("copilot initializes session and runs with readOnly false", async () => {
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => ({
    stdout: [
      '{"type":"assistant.message","data":{"content":"copilot response 2"}}',
      `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
    ].join("\n"),
    stderr: "",
  }));

  const state = { kind: "copilot", sessionId: null, model: null, effort: null };
  const response = await runCopilot(state, "copilot prompt 2", {
    cwd: "/dir",
    readOnly: false,
  });

  expect(response).toBe("copilot response 2");
  const requestedSessionId = vi.mocked(exec).mock.calls[0][1][1];
  expect(requestedSessionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  expect(state.sessionId).toBe(requestedSessionId);
  expect(exec).toHaveBeenCalledWith(
    "copilot",
    [
      "--session-id",
      requestedSessionId,
      "-s",
      "--no-ask-user",
      "--output-format",
      "json",
      "--allow-all",
    ],
    {
      cwd: "/dir",
      input: "copilot prompt 2",
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
    },
  );
});

// Usefulness: verifies a failed first Copilot worker turn leaves no session id, so the next worker turn still carries the preamble.
test("a failed first copilot worker turn leaves sessionId null and the next turn carries the preamble", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec)
    .mockRejectedValueOnce(new Error("copilot auth failure"))
    .mockImplementationOnce(async (_command, args) => ({
      stdout: [
        '{"type":"assistant.message","data":{"content":"done"}}',
        `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
      ].join("\n"),
      stderr: "",
    }));

  const role = { kind: "copilot", sessionId: null, model: null, effort: null };
  const first = await runChild({ role, roleName: "worker", prompt: "do the task", cwd: "/dir" });

  expect(first.status).toBe("error");
  expect(role.sessionId).toBeNull();
  expect(vi.mocked(exec).mock.calls[0][2].input).toContain(
    "You are the implementation agent (worker)",
  );

  const second = await runChild({
    role,
    roleName: "worker",
    prompt: "retry the task",
    cwd: "/dir",
  });

  expect(second.status).toBe("ok");
  expect(vi.mocked(exec).mock.calls[1][2].input).toContain(
    "You are the implementation agent (worker)",
  );
  expect(role.sessionId).toBe(vi.mocked(exec).mock.calls[1][1][1]);
});

// Usefulness: verifies a first turn stores the id Copilot reports when it differs from the pre-assigned one, so the next turn resumes the real session.
test("copilot stores the reported id when it differs from the pre-assigned id on a first turn", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"Other session"}}',
      '{"type":"result","sessionId":"copilot-other-sess","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: null, model: null, effort: null };
  const response = await runCopilot(state, "copilot first turn prompt", {
    cwd: "/dir",
    readOnly: false,
  });

  expect(response).toBe("Other session");
  expect(state.sessionId).toBe("copilot-other-sess");
});

// Usefulness: verifies a first turn that reports an id then fails response validation keeps that id and resumes with the full rule set.
test("a first copilot worker turn that reports an id then fails keeps the id and the next turn resumes it", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec)
    .mockResolvedValueOnce({
      stdout: '{"type":"result","sessionId":"copilot-reported-sess","exitCode":0}',
      stderr: "",
    })
    .mockResolvedValueOnce({
      stdout: [
        '{"type":"assistant.message","data":{"content":"done"}}',
        '{"type":"result","sessionId":"copilot-reported-sess","exitCode":0}',
      ].join("\n"),
      stderr: "",
    });

  const role = { kind: "copilot", sessionId: null, model: null, effort: null };
  const first = await runChild({ role, roleName: "worker", prompt: "do the task", cwd: "/dir" });

  expect(first.status).toBe("error");
  expect(first.error).toContain("Copilot did not return response text.");
  expect(role.sessionId).toBe("copilot-reported-sess");

  const second = await runChild({
    role,
    roleName: "worker",
    prompt: "retry the task",
    cwd: "/dir",
  });

  expect(second.status).toBe("ok");
  expect(vi.mocked(exec).mock.calls[1][1][1]).toBe("copilot-reported-sess");
  expect(vi.mocked(exec).mock.calls[1][2].input).toContain(
    "You are the implementation agent (worker)",
  );
  expect(vi.mocked(exec).mock.calls[1][2].input).not.toContain("The first-turn rules still hold.");
  expect(role.sessionId).toBe("copilot-reported-sess");
});

// Usefulness: verifies a resumed turn that fails response validation never changes its id.
test("copilot keeps the stored id when a resumed turn fails response validation", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: '{"type":"result","sessionId":"copilot-stored","exitCode":0}',
    stderr: "",
  });
  const state = { kind: "copilot", sessionId: "copilot-stored", model: null, effort: null };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("response text");
  expect(state.sessionId).toBe("copilot-stored");
});

// Usefulness: verifies a failed first turn keeps the session id the CLI reported in its result event, and keeps none when the failed output reports none and saved no turn (issue #360, ADR 0030).
test("copilot keeps the reported session id of a failed first turn", async () => {
  const error = new Error("Copilot failed");
  error.stdout = '{"type":"result","sessionId":"copilot-reported","exitCode":1}';
  vi.mocked(exec).mockRejectedValueOnce(error);

  const state = { kind: "copilot", sessionId: null, model: null, effort: null };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toBe(error);
  expect(state.sessionId).toBe("copilot-reported");

  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("Copilot failed"), { stdout: '{"type":"session.tools_updated"}' }),
  );
  const silent = { kind: "copilot", sessionId: null, model: null, effort: null };
  await expect(runCopilot(silent, "p", { cwd: "/dir" })).rejects.toThrow("Copilot failed");
  expect(silent.sessionId).toBeNull();
});

// Usefulness: verifies an ID-only failed first turn keeps pending rules and the init task for the next turn.
test("a failed Copilot first turn that only reported an id keeps pending rules and task", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: '{"type":"result","sessionId":"copilot-reported","exitCode":1}' }),
  );
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => ({
    stdout: [
      '{"type":"assistant.message","data":{"content":"done"}}',
      `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
    ].join("\n"),
    stderr: "",
  }));
  const role = freshState();
  const task = "Fix the flaky test.";
  const first = await runChild({
    role,
    roleName: "worker",
    prompt: "do the task",
    task,
    cwd: "/dir",
  });
  expect(first.status).toBe("error");
  expect(role.sessionId).toBe("copilot-reported");
  const second = await runChild({
    role,
    roleName: "worker",
    prompt: "retry",
    task,
    cwd: "/dir",
  });
  expect(second.status).toBe("ok");
  const input = vi.mocked(exec).mock.calls[1][2].input;
  expect(input).toContain("You are the implementation agent (worker)");
  expect(input).toContain("Fix the flaky test.");
  expect(input).not.toContain("The first-turn rules still hold.");
});

// Usefulness: verifies a failed resumed turn never changes its id, whatever the result reports.
test("copilot keeps the stored session id when a resumed turn fails", async () => {
  const error = new Error("Copilot failed");
  error.stdout = '{"type":"result","sessionId":"copilot-other","exitCode":1}';
  vi.mocked(exec).mockRejectedValueOnce(error);

  const state = { kind: "copilot", sessionId: "copilot-stored", model: null, effort: null };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toBe(error);
  expect(state.sessionId).toBe("copilot-stored");
});

// Usefulness: verifies a successful result whose session id is truthy but not a string, such as a number or an object, fails the turn with a clear error instead of returning success with no stored id. A first turn keeps no id, and a resumed turn keeps its stored id (issue #360).
test.each([
  ["a number", 42],
  ["an object", { id: "x" }],
])("copilot rejects %s as the reported session id", async (_name, id) => {
  const stdout = [
    { type: "assistant.message", data: { content: "ok" } },
    { type: "result", sessionId: id, exitCode: 0 },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const first = { kind: "copilot", sessionId: null, model: null, effort: null };
  await expect(runCopilot(first, "p", { cwd: "/dir" })).rejects.toThrow(
    "Copilot did not return a session ID.",
  );
  expect(first.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const resumed = { kind: "copilot", sessionId: "stored", model: null, effort: null };
  await expect(runCopilot(resumed, "p", { cwd: "/dir" })).rejects.toThrow(
    "Copilot did not return a session ID.",
  );
  expect(resumed.sessionId).toBe("stored");
});

// Usefulness: verifies the adapter selects the id from the last result event, then validates that selected id, so a later valid id never rescues an invalid or mismatched selected one. A resumed turn keeps its stored id on every failure (issue #360).
test.each([
  ["invalid then valid, first turn", [42, "good"], null, "good"],
  ["valid then invalid, first turn", ["good", 42], null, "ERR_ID"],
  ["valid then different valid, first turn", ["a", "b"], null, "b"],
  ["stored then invalid, resumed turn", ["stored", 42], "stored", "ERR_ID"],
  ["stored then different, resumed turn", ["stored", "other"], "stored", "ERR_MISMATCH"],
  ["different then stored, resumed turn", ["other", "stored"], "stored", "stored"],
])("copilot selects then validates the id: %s", async (_name, ids, requested, expected) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      { type: "assistant.message", data: { content: "ok" } },
      ...ids.map((id) => ({ type: "result", sessionId: id, exitCode: 0 })),
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
    stderr: "",
  });
  const state = { kind: "copilot", sessionId: requested, model: null, effort: null };
  const call = runCopilot(state, "p", { cwd: "/dir" });

  if (expected === "ERR_ID" || expected === "ERR_MISMATCH") {
    await expect(call).rejects.toThrow(
      expected === "ERR_ID"
        ? "Copilot did not return a session ID."
        : "Copilot did not resume the expected session.",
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

async function runCopilotAudit(messages, parse = parseFindings) {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      ...messages.map((content) =>
        JSON.stringify({ type: "assistant.message", data: { content } }),
      ),
      '{"type":"result","sessionId":"s-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });
  const state = { kind: "copilot", sessionId: "s-1", model: null, effort: null };
  await runCopilot(state, "p", { cwd: "/dir", separateMessages: true });
  return selectAuditMessage(state.assistantMessages, parse);
}

// Usefulness: verifies a copilot audit turn selects the last message that parses as findings, so commentary before an unfenced findings document does not hide it.
test("copilot audit turn parses findings from the final unfenced document", async () => {
  const response = await runCopilotAudit(["Looking at the revision now.", findingsDocument(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies a copilot audit turn selects the last message that parses as findings, so later valid findings win over an earlier empty findings document.
test("copilot audit turn parses later findings over an earlier empty document", async () => {
  const response = await runCopilotAudit([fencedFindings(0), fencedFindings(1)]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});

// Usefulness: verifies a copilot audit turn selects the last message that parses as findings, so fenced findings survive a late acknowledgment.
test("copilot audit turn parses findings before a late acknowledgment", async () => {
  const response = await runCopilotAudit([fencedFindings(1), "Noted the late event."]);
  expect(parseFindings(response)).toEqual(expectedFinding);
});
// Usefulness: verifies a copilot audit turn selects the last message that parses as findings, so a Conclusion line inside a finding body does not act as a report label.
test("copilot audit turn parses findings whose body holds a Conclusion line before a late acknowledgment", async () => {
  const doc = JSON.stringify({
    findings: [
      { title: "reload", body: "Conclusion: reload loses a stored setting.", evidence: "e" },
    ],
  });
  const response = await runCopilotAudit(["```json\n" + doc + "\n```", "Noted the late event."]);
  expect(parseFindings(response)).toEqual([
    {
      title: "reload",
      body: "Conclusion: reload loses a stored setting.",
      evidence: "e",
      existingIssue: null,
    },
  ]);
});

// Usefulness: verifies a copilot audit turn with no findings document in any message selects the final message, so the audit parser rejects the reply as before.
test("copilot audit turn rejects a reply with no findings document in any message", async () => {
  const response = await runCopilotAudit(["Working on it.", "No findings document here."]);
  expect(parseFindings(response)).toBeNull();
});
// Usefulness: verifies a copilot match phase selects the last message that parses as a match document, so a match document survives a late acknowledgment.
test("copilot match phase parses a match document before a late acknowledgment", async () => {
  const doc = JSON.stringify({ matches: [{ id: 0, existingIssue: 7 }] });
  const response = await runCopilotAudit(
    ["```json\n" + doc + "\n```", "Noted the late event."],
    parseMatches,
  );
  expect(parseMatches(response)).toEqual([{ id: 0, existingIssue: 7 }]);
});

// Usefulness: verifies a copilot merge phase selects the last message that parses as a valid merge document with sources, so it survives a plain findings recap.
test("copilot merge phase parses a merge document before a findings recap", async () => {
  const doc = JSON.stringify({
    findings: [{ title: "t", body: "b", evidence: "e", sources: [0] }],
  });
  const response = await runCopilotAudit(
    ["```json\n" + doc + "\n```", fencedFindings(1)],
    parseMergedFindings,
  );
  expect(parseMergedFindings(response)).toEqual([
    { sources: [0], title: "t", body: "b", evidence: "e", existingIssue: null },
  ]);
});

// Usefulness: verifies a copilot match phase with no match document in any message falls back to the final message, so validation refuses the reply as before.
test("copilot match phase refuses a reply with no match document in any message", async () => {
  const response = await runCopilotAudit(
    ["Working on it.", "No match document here."],
    parseMatches,
  );
  expect(validateMatches(parseMatches(response), [0], [7])).toBeNull();
});

// Usefulness: verifies a late assistant message with no closing block does not replace the earlier block of the turn (issue #449).
test("copilot returns the earlier closing block when the last message holds none", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      JSON.stringify({ type: "assistant.message", data: { content: `Work done.\n${BLOCK}` } }),
      JSON.stringify({ type: "assistant.message", data: { content: "Noted the late event." } }),
      '{"type":"result","sessionId":"s-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "s-1", model: null, effort: null };
  const response = await runCopilot(state, "p", { cwd: "/dir" });

  expect(response).toBe(`Work done.\n${BLOCK}`);
});

// Usefulness: verifies a final malformed reject block wins over an earlier accept, so the parent sees it as raw and never an accept (issue #449).
test("copilot keeps a final unparseable reject block over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const reject = '```agent-loop-report\n{"conclusion":"no","verdict":"reject"}';
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      JSON.stringify({ type: "assistant.message", data: { content: accept } }),
      JSON.stringify({ type: "assistant.message", data: { content: reject } }),
      '{"type":"result","sessionId":"s-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "s-1", model: null, effort: null };
  const response = await runCopilot(state, "p", { cwd: "/dir" });

  expect(response).toBe(reject);
  expect(parseReportRecord(response, { reviewer: true }).report).toBeNull();
  expect(parseReportRecord(response, { reviewer: true }).verdict).not.toBe("accept");
});

// Usefulness: verifies a final spaceless numbered report that the parser cannot read still wins over an earlier accept and surfaces as raw (issue #449).
test("copilot keeps a final spaceless numbered report over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const numbered = "```agent-loop-report\n{not json}\n```";
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      JSON.stringify({ type: "assistant.message", data: { content: accept } }),
      JSON.stringify({ type: "assistant.message", data: { content: numbered } }),
      '{"type":"result","sessionId":"s-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "s-1", model: null, effort: null };
  const response = await runCopilot(state, "p", { cwd: "/dir" });

  expect(response).toBe(numbered);
  expect(parseReportRecord(response, { reviewer: true }).verdict).not.toBe("accept");
});

// Usefulness: verifies a final report whose labels follow letters in list items still wins over an earlier accept and surfaces as raw (issue #449).
test("copilot keeps a final letter-prefixed list report over an earlier accept block", async () => {
  const accept = `${BLOCK}\nVerdict: accept`;
  const lettered =
    '```agent-loop-report\n{"conclusion":"ok.","why":"w.","blockers":"none","verdict":"accept","extra":"x"}\n```';
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      JSON.stringify({ type: "assistant.message", data: { content: accept } }),
      JSON.stringify({ type: "assistant.message", data: { content: lettered } }),
      '{"type":"result","sessionId":"s-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "s-1", model: null, effort: null };
  const response = await runCopilot(state, "p", { cwd: "/dir" });

  expect(response).toBe(lettered);
  expect(parseReportRecord(response, { reviewer: true }).verdict).toBeNull();
});

// Usefulness: verifies the reviewer-only Codex sandbox input changes no copilot invocation, so the opt-in reaches Codex alone (issue #421).
test("copilot invocation is identical with the reviewer sandbox input on and off", async () => {
  vi.mocked(exec).mockClear();
  const reply = {
    stdout: [
      '{"type":"assistant.message","data":{"content":"ok"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  };
  vi.mocked(exec).mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
  const turn = (extra) =>
    runCopilot({ kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null }, "p", {
      cwd: "/dir",
      readOnly: true,
      ...extra,
    });

  await turn({});
  await turn({ sandbox: "workspace-write" });

  const [off, on] = vi.mocked(exec).mock.calls;
  expect(on).toEqual(off);
});

const message = (data) =>
  JSON.stringify({ type: "assistant.message", data: { content: "a", ...data } });
const resolvedFrom = async (
  messages,
  state = { kind: "copilot", sessionId: null, model: null },
) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [...messages, '{"type":"result","sessionId":"s1","exitCode":0}'].join("\n"),
    stderr: "",
  });
  await runCopilot(state, "p", { cwd: "/dir" });
  return state.resolvedModel;
};

// Usefulness: --continue-from compares the model Copilot resolved, which its assistant messages name; one model across the messages is unambiguous.
test("copilot records the one model its assistant messages name as resolvedModel", async () => {
  expect(await resolvedFrom([message({ model: "m-1" }), message({ model: "m-1" })])).toBe("m-1");
  expect(await resolvedFrom([message({ model: "m-1" }), message({})])).toBe("m-1");
});

// Usefulness: a false resolved model would refuse or pass a continuation wrongly, so messages that name different models, and every malformed `model` value, record none.
test.each([
  ["different models", [message({ model: "m-1" }), message({ model: "m-2" })]],
  ["no model", [message({})]],
  ["an empty model", [message({ model: "" })]],
  ["a blank model", [message({ model: "  " })]],
  ["a number", [message({ model: 7 })]],
  ["an object", [message({ model: {} })]],
  ["a valid model beside a malformed one", [message({ model: "m-1" }), message({ model: 7 })]],
  ["a model with whitespace", [message({ model: "m 1" })]],
])("copilot marks the turn unresolved for %s", async (_label, messages) => {
  expect(await resolvedFrom(messages)).toBeNull();
});

// Usefulness: the record describes the latest turn, so a turn with unreadable or ambiguous evidence replaces an earlier model with unresolved (null) instead of leaving a stale model that a later --continue-from would compare against.
test.each([
  ["no model", [message({})]],
  ["different models", [message({ model: "m-2" }), message({ model: "m-3" })]],
  ["a malformed model", [message({ model: 7 })]],
])(
  "copilot replaces the earlier resolvedModel with unresolved for %s",
  async (_label, messages) => {
    const state = { kind: "copilot", sessionId: null, model: null, resolvedModel: "m-1" };
    expect(await resolvedFrom(messages, state)).toBeNull();
  },
);

// Usefulness: verifies a single new model replaces the earlier one, so the record describes the
// model the turn named. The table above covers only unresolved evidence.
test("copilot replaces the earlier resolvedModel when a turn names another single model", async () => {
  const state = { kind: "copilot", sessionId: null, model: null, resolvedModel: "m-1" };
  expect(await resolvedFrom([message({ model: "m-2" })], state)).toBe("m-2");
});

const copilotFailure = (overrides = {}) =>
  Object.assign(new Error("copilot exited with code 1."), {
    name: "ExecError",
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
    ...overrides,
  });

const recordedState = () => ({
  kind: "copilot",
  sessionId: null,
  model: null,
  resolvedModel: "m-1",
});

// Usefulness: the session ran on the model a failed turn names, so the record must follow it (review probe: the record kept A while the failed turn named B).
test("copilot records the model a failed turn names, replacing the earlier one", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({
      stdout: [message({ model: "m-2" }), '{"type":"result","sessionId":"s1"}'].join("\n"),
    }),
  );
  const state = recordedState();
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("exited");
  expect(state.resolvedModel).toBe("m-2");
});

// Usefulness: a turn that ran and named no single model may have run on another model, so the record becomes unresolved on every failure path: a non-zero exit with no or ambiguous output, a timeout, a cancel, a signal, and an exit 0 with no result event.
test.each([
  ["a non-zero exit with no output", copilotFailure()],
  [
    "a non-zero exit with different models",
    copilotFailure({ stdout: [message({ model: "m-2" }), message({ model: "m-3" })].join("\n") }),
  ],
  ["a timeout", copilotFailure({ timedOut: true })],
  ["a cancel", copilotFailure({ isCanceled: true })],
  ["a signal", copilotFailure({ isTerminated: true, exitCode: undefined })],
])("copilot marks the record unresolved after %s", async (_label, failure) => {
  vi.mocked(exec).mockRejectedValueOnce(failure);
  const state = recordedState();
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: verifies an exit 0 with no result event clears the model, so a malformed reply
// leaves no stale model behind.
test("copilot marks the record unresolved after an exit 0 with no result event", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: "garbage", stderr: "" });
  const state = recordedState();
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("session ID");
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: the record describes the session the role keeps. A turn whose output reports no session cannot be tied to the kept session, so the record is unresolved even when the output names a model.
test("copilot marks the record unresolved when the output names no session", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: message({ model: "m-2" }), stderr: "" });
  const state = recordedState();
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("session ID");
  expect(state.resolvedModel).toBeNull();
});

const turnOf = (sessionId, model) =>
  [message({ model }), JSON.stringify({ type: "result", sessionId, exitCode: 0 })].join("\n");

// Usefulness: reported outcome. A resumed turn whose result is another session naming B keeps the original session id, so the record must not become B (a continuation would refuse A and accept B against the kept session). The record is unresolved, so a continuation compares nothing.
test("copilot does not record the model of a session the role does not keep", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: turnOf("s-other", "m-2"), stderr: "" });
  const state = { ...recordedState(), sessionId: "s-kept" };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("did not resume");
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBeNull();

  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const now of ["m-1", "m-2"]) {
      const roles = {
        orchestrator: { kind: "codex", model: null, effort: null },
        worker: { ...state },
        reviewer: { kind: "agy", model: null, effort: null },
      };
      const probe = vi.fn(async (probed) => {
        probed.resolvedModel = now;
      });
      await expect(verifyResolvedModels(roles, { probe })).resolves.toBeUndefined();
      expect(probe).not.toHaveBeenCalled();
    }
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: a resumed turn that reports the retained session records its model, and a first turn records the session it adopts.
test("copilot records the model of the retained or adopted session", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: turnOf("s-kept", "m-2"), stderr: "" });
  const resumed = { ...recordedState(), sessionId: "s-kept" };
  await runCopilot(resumed, "p", { cwd: "/dir" });
  expect(resumed.resolvedModel).toBe("m-2");

  vi.mocked(exec).mockResolvedValueOnce({ stdout: turnOf("s-new", "m-2"), stderr: "" });
  const first = recordedState();
  await runCopilot(first, "p", { cwd: "/dir" });
  expect(first.sessionId).toBe("s-new");
  expect(first.resolvedModel).toBe("m-2");
});

// Usefulness: the same session rule holds on a failed turn.
test.each([
  ["the retained session", "s-kept", "m-2"],
  ["another session", "s-other", null],
  ["no session", undefined, null],
])("copilot failed turn that reports %s", async (_label, reported, expected) => {
  const result = reported ? [JSON.stringify({ type: "result", sessionId: reported })] : [];
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: [message({ model: "m-2" }), ...result].join("\n") }),
  );
  const state = { ...recordedState(), sessionId: "s-kept" };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBe(expected);
});

// Usefulness: verifies a failed first turn records the model only when it adopts the reported
// session, so a model from an unadopted session is not recorded.
test("copilot failed first turn records the model only with the session it adopts", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({
      stdout: [message({ model: "m-2" }), '{"type":"result","sessionId":"s-new"}'].join("\n"),
    }),
  );
  const adopted = recordedState();
  await expect(runCopilot(adopted, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(adopted.sessionId).toBe("s-new");
  expect(adopted.resolvedModel).toBe("m-2");

  vi.mocked(exec).mockRejectedValueOnce(copilotFailure({ stdout: message({ model: "m-2" }) }));
  const none = recordedState();
  await expect(runCopilot(none, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(none.sessionId).toBeNull();
  expect(none.resolvedModel).toBeNull();
});

// Usefulness: a process that never started ran no model, so the earlier record stays.
test("copilot leaves the record alone when the process never started", async () => {
  vi.mocked(exec).mockRejectedValueOnce(copilotFailure({ exitCode: undefined }));
  const state = recordedState();
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(state.resolvedModel).toBe("m-1");
});

const resultOf = (sessionId) => JSON.stringify({ type: "result", sessionId, exitCode: 0 });

// Usefulness: one consistent source. The adapter takes the session from the last result event, so a stream whose events name more than one session cannot tie its messages' model to the session the role keeps, and records unresolved. Before, a first result of another session was ignored and the model was recorded for the retained session.
test.each([
  [
    "two result events of different sessions",
    [message({ model: "m-2" }), resultOf("s-other"), resultOf("s-kept")],
  ],
  [
    "an event whose data names another session",
    [
      JSON.stringify({ type: "session.start", data: { sessionId: "s-other" } }),
      message({ model: "m-2" }),
      resultOf("s-kept"),
    ],
  ],
  [
    "an event with a malformed session",
    [JSON.stringify({ type: "x", session_id: 7 }), message({ model: "m-2" }), resultOf("s-kept")],
  ],
])("copilot records unresolved for %s", async (_label, lines) => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: lines.join("\n"), stderr: "" });
  const state = { ...recordedState(), sessionId: "s-kept" };
  await runCopilot(state, "p", { cwd: "/dir" }).catch(() => {});
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: a normal single-session stream still records its model, also when another event repeats the same session.
test("copilot records the model of a single-session stream", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      JSON.stringify({ type: "session.start", data: { sessionId: "s-kept" } }),
      message({ model: "m-2" }),
      resultOf("s-kept"),
    ].join("\n"),
    stderr: "",
  });
  const state = { ...recordedState(), sessionId: "s-kept" };
  await runCopilot(state, "p", { cwd: "/dir" });
  expect(state.resolvedModel).toBe("m-2");
});

// Usefulness: the same single-source rule holds on a failed turn.
test("copilot failed turn with mixed sessions records unresolved", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({
      stdout: [message({ model: "m-2" }), resultOf("s-other"), resultOf("s-kept")].join("\n"),
    }),
  );
  const state = { ...recordedState(), sessionId: "s-kept" };
  await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
  expect(state.resolvedModel).toBeNull();
});

// Session files in a fake Copilot home, in the shape that Copilot CLI 1.0.96-2 writes (issue #642).
// `events` lists the event types of `events.jsonl`; null writes `workspace.yaml` only, as a failed
// first turn with a bad model leaves.
async function withCopilotHome(body) {
  const home = await mkdtemp(join(tmpdir(), "copilot-home-"));
  vi.stubEnv("COPILOT_HOME", home);
  const writeSession = async (id, events) => {
    const dir = join(home, "session-state", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "workspace.yaml"), `id: ${id}\n`);
    if (events) {
      await writeFile(
        join(dir, "events.jsonl"),
        events.map((type) => JSON.stringify({ type, data: {} })).join("\n"),
      );
    }
  };
  try {
    await body(writeSession, home);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

const freshState = () => ({ kind: "copilot", sessionId: null, model: null, effort: null });

// Rejects like a failed first turn after the CLI saved a session under the pre-assigned id.
const failAfterSession = (writeSession, events, error) =>
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    await writeSession(args[1], events);
    throw error;
  });

// Usefulness: a failed first turn that printed no id but left a session holding the turn keeps the pre-assigned id with the unconfirmed mark, so the next turn resumes it without the preamble (issue #642, ADR 0030).
test("a failed first copilot worker turn that saved a session keeps the pre-assigned id", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      ["session.start", "user.message", "tool.execution_start"],
      copilotFailure({ stdout: '{"type":"tool.execution_start","data":{}}' }),
    );
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => ({
      stdout: [
        '{"type":"assistant.message","data":{"content":"done"}}',
        `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
      ].join("\n"),
      stderr: "",
    }));

    const role = freshState();
    const first = await runChild({ role, roleName: "worker", prompt: "do the task", cwd: "/dir" });
    const preassigned = vi.mocked(exec).mock.calls[0][1][1];

    expect(first.status).toBe("error");
    expect(role.sessionId).toBe(preassigned);
    expect(role.sessionUnconfirmed).toBe(true);

    const second = await runChild({ role, roleName: "worker", prompt: "retry", cwd: "/dir" });

    expect(second.status).toBe("ok");
    expect(vi.mocked(exec).mock.calls[1][1][1]).toBe(preassigned);
    expect(vi.mocked(exec).mock.calls[1][2].input).not.toContain(
      "You are the implementation agent (worker)",
    );
    expect(role.sessionId).toBe(preassigned);
    expect(role.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: verifies a failed Copilot first turn that saved the prompt counts the init task sent, with no second preamble.
test("a failed Copilot first turn that saved a session does not resend the preamble or task", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      ["session.start", "user.message", "tool.execution_start"],
      copilotFailure({ stdout: '{"type":"tool.execution_start","data":{}}' }),
    );
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => ({
      stdout: [
        '{"type":"assistant.message","data":{"content":"done"}}',
        `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
      ].join("\n"),
      stderr: "",
    }));
    const role = freshState();
    const task = "Fix the flaky test.";
    const first = await runChild({
      role,
      roleName: "worker",
      prompt: "do the task",
      task,
      cwd: "/dir",
    });
    const second = await runChild({
      role,
      roleName: "worker",
      prompt: "retry",
      task,
      cwd: "/dir",
    });
    expect(first.status).toBe("error");
    expect(second.status).toBe("ok");
    const input = vi.mocked(exec).mock.calls[1][2].input;
    expect(input).not.toContain("You are the implementation agent (worker)");
    expect(input).not.toContain("Fix the flaky test.");
  });
});

// Usefulness: a failure that saved no user message, such as a bad model, an unsupported effort, or a kill before the prompt was recorded, leaves no stale id, so the next turn carries the preamble.
test.each([
  ["no session directory at all", undefined],
  ["a session directory with no events file (bad model)", null],
  ["an events file with no user message", ["session.start", "session.shutdown"]],
])("a failed first copilot turn keeps no id with %s", async (_name, events) => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
      if (events !== undefined) await writeSession(args[1], events);
      throw copilotFailure({ stdout: '{"type":"session.mcp_servers_loaded","data":{}}' });
    });
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBeNull();
    expect(state.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: an error in the middle of a model call ends the stream with no result event, like a kill does. The session file decides, so the saved turn is kept.
test("a first copilot turn that fails mid-turn with an error event keeps the pre-assigned id", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      ["session.start", "user.message", "assistant.turn_start"],
      copilotFailure({
        stdout: [
          '{"type":"assistant.turn_start","data":{}}',
          '{"type":"model.call_start","data":{}}',
          '{"type":"session.error","data":{"message":"model error"}}',
        ].join("\n"),
      }),
    );
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBe(vi.mocked(exec).mock.calls[0][1][1]);
    expect(state.sessionUnconfirmed).toBe(true);
  });
});

// Usefulness: a relative COPILOT_HOME resolves against the role cwd, as Copilot CLI 1.0.96-2 does (issue #678, ADR 0030), so the session that the CLI saved there is found and kept.
test("a failed first copilot turn keeps the id of a session under a relative COPILOT_HOME of the role cwd", async () => {
  const roleCwd = await mkdtemp(join(tmpdir(), "copilot-role-cwd-"));
  vi.stubEnv("COPILOT_HOME", "relative-home");
  try {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
      const dir = join(roleCwd, "relative-home", "session-state", args[1]);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "events.jsonl"),
        JSON.stringify({ type: "user.message", data: {} }),
      );
      throw copilotFailure({ stdout: '{"type":"tool.execution_start","data":{}}' });
    });
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: roleCwd })).rejects.toThrow();
    expect(state.sessionId).toBe(vi.mocked(exec).mock.calls[0][1][1]);
    expect(state.sessionUnconfirmed).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(roleCwd, { recursive: true, force: true });
  }
});

// Usefulness: Copilot CLI 1.0.96-2 expands neither `~` nor an environment variable reference in COPILOT_HOME (ADR 0030), so a literal form reads the session store under the role cwd. An adapter that expands either form reads the wrong store and loses the saved turn.
test.each([
  ["a tilde", "~/cphome"],
  ["a $HOME reference", "$HOME/cphome"],
])(
  "a failed first copilot turn keeps the id of a session under a literal COPILOT_HOME with %s",
  async (_name, value) => {
    const roleCwd = await mkdtemp(join(tmpdir(), "copilot-role-cwd-"));
    const userHome = await mkdtemp(join(tmpdir(), "copilot-user-home-"));
    // A defined home that differs from the role cwd, so any expansion reads another store.
    vi.stubEnv("HOME", userHome);
    vi.stubEnv("USERPROFILE", userHome);
    vi.stubEnv("COPILOT_HOME", value);
    try {
      vi.mocked(exec).mockReset();
      vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
        const dir = join(roleCwd, ...value.split("/"), "session-state", args[1]);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "events.jsonl"),
          JSON.stringify({ type: "user.message", data: {} }),
        );
        throw copilotFailure({ stdout: '{"type":"tool.execution_start","data":{}}' });
      });
      const state = freshState();
      await expect(runCopilot(state, "p", { cwd: roleCwd })).rejects.toThrow();
      expect(state.sessionId).toBe(vi.mocked(exec).mock.calls[0][1][1]);
      expect(state.sessionUnconfirmed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(roleCwd, { recursive: true, force: true });
      await rm(userHome, { recursive: true, force: true });
    }
  },
);

// Usefulness: a process that never started saved nothing, so a session file under the id (a stale one from another run) cannot make the adapter keep it.
test("a first copilot turn whose process never started keeps no id", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      ["session.start", "user.message"],
      copilotFailure({ exitCode: undefined }),
    );
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBeNull();
  });
});

// Usefulness: an id that the result event reports is confirmed, so it wins over the pre-assigned id and carries no mark.
test("a failed first copilot turn keeps a reported id without the unconfirmed mark", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      ["session.start", "user.message"],
      copilotFailure({ stdout: '{"type":"result","sessionId":"copilot-reported","exitCode":1}' }),
    );
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBe("copilot-reported");
    expect(state.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: an unconfirmed id whose session file is gone (the store was cleared) is refused before any CLI starts, so the runtime reruns the turn as a first turn with the preamble.
test("a worker turn reruns as a first turn when the unconfirmed copilot session is gone", async () => {
  await withCopilotHome(async () => {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => ({
      stdout: [
        `{"type":"assistant.message","data":{"content":${JSON.stringify("Conclusion: done\nWhy: ok\nBlockers: none")}}}`,
        `{"type":"result","sessionId":${JSON.stringify(String(args[1]))},"exitCode":0}`,
      ].join("\n"),
      stderr: "",
    }));
    const stale = "44444444-4444-4444-8444-444444444444";
    const role = { ...freshState(), sessionId: stale, sessionUnconfirmed: true };

    const result = await runChild({ role, roleName: "worker", prompt: "retry", cwd: "/dir" });

    expect(result.status).toBe("ok");
    expect(vi.mocked(exec)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(exec).mock.calls[0][1][1]).not.toBe(stale);
    expect(vi.mocked(exec).mock.calls[0][2].input).toContain(
      "You are the implementation agent (worker)",
    );
    expect(role.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: a confirmed id resumes with no session file check, so a CLI that keeps its sessions elsewhere is never refused for an id that its own output reported.
test("copilot resumes a confirmed id without a session file", async () => {
  await withCopilotHome(async () => {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockResolvedValueOnce({
      stdout: [
        '{"type":"assistant.message","data":{"content":"ok"}}',
        '{"type":"result","sessionId":"copilot-confirmed","exitCode":0}',
      ].join("\n"),
      stderr: "",
    });
    const state = { ...freshState(), sessionId: "copilot-confirmed" };
    await expect(runCopilot(state, "p", { cwd: "/dir" })).resolves.toBe("ok");
  });
});

const SAVED = ["session.start", "user.message"];

// Usefulness: an id that the failed output reports but that is not a valid session id stores nothing on a first turn, even when a turn was saved under the pre-assigned id (ADR 0027 decision 1, ADR 0030 decision 1).
test.each([
  ["an empty string", ""],
  ["a number", 42],
  ["an object", { id: "x" }],
])("a failed first copilot turn that reports %s as its id keeps none", async (_name, id) => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    failAfterSession(
      writeSession,
      SAVED,
      copilotFailure({ stdout: JSON.stringify({ type: "result", sessionId: id, exitCode: 1 }) }),
    );
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBeNull();
    expect(state.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: a successful exit whose result id is not a valid session id stores nothing on a first turn, even when a turn was saved under the pre-assigned id.
test("a first copilot turn whose exit 0 result reports an invalid id keeps none", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
      await writeSession(args[1], SAVED);
      return {
        stdout: [
          '{"type":"assistant.message","data":{"content":"ok"}}',
          '{"type":"result","sessionId":42,"exitCode":0}',
        ].join("\n"),
        stderr: "",
      };
    });
    const state = freshState();
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow("session ID");
    expect(state.sessionId).toBeNull();
    expect(state.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: the mark clears only for the id that a result confirms, so a result of another id never lets a later resume skip the session check for the retained id.
test.each([
  ["succeeds", async (id) => ({ stdout: [message({ model: "m" }), resultOf(id)].join("\n") })],
  ["fails", async (id) => Promise.reject(copilotFailure({ stdout: resultOf(id) }))],
])(
  "a resumed unconfirmed copilot turn that %s with another id keeps the mark",
  async (_name, answer) => {
    await withCopilotHome(async (writeSession) => {
      vi.mocked(exec).mockReset();
      const kept = "55555555-5555-4555-8555-555555555555";
      await writeSession(kept, SAVED);
      vi.mocked(exec).mockImplementationOnce(() => answer("copilot-other"));
      const state = { ...freshState(), sessionId: kept, sessionUnconfirmed: true };
      await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
      expect(state.sessionId).toBe(kept);
      expect(state.sessionUnconfirmed).toBe(true);
    });
  },
);

// Usefulness: a resumed unconfirmed turn that reports its own id is confirmed, so the mark clears on a failure as on a success.
test("a resumed unconfirmed copilot turn that fails with its own id clears the mark", async () => {
  await withCopilotHome(async (writeSession) => {
    vi.mocked(exec).mockReset();
    const kept = "66666666-6666-4666-8666-666666666666";
    await writeSession(kept, SAVED);
    vi.mocked(exec).mockRejectedValueOnce(copilotFailure({ stdout: resultOf(kept) }));
    const state = { ...freshState(), sessionId: kept, sessionUnconfirmed: true };
    await expect(runCopilot(state, "p", { cwd: "/dir" })).rejects.toThrow();
    expect(state.sessionId).toBe(kept);
    expect(state.sessionUnconfirmed).toBeUndefined();
  });
});

// Usefulness: a symlinked session directory or events file is never followed out of the session store, as the Claude ownership check refuses a symlinked project directory or session file.
test.for([
  ["a symlinked session directory", "dir"],
  ["a symlinked events file", "file"],
])("copilot finds no saved turn behind %s", async ([_name, kind], ctx) => {
  await withCopilotHome(async (writeSession, home) => {
    vi.mocked(exec).mockReset();
    const id = "77777777-7777-4777-8777-777777777777";
    const real = "88888888-8888-4888-8888-888888888888";
    await writeSession(real, SAVED);
    const store = join(home, "session-state");
    try {
      if (kind === "dir") {
        await symlink(join(store, real), join(store, id), "junction");
      } else {
        await mkdir(join(store, id));
        await symlink(join(store, real, "events.jsonl"), join(store, id, "events.jsonl"), "file");
      }
    } catch (err) {
      if (err?.code === "EPERM") ctx.skip();
      throw err;
    }
    const caught = await runCopilot(
      { ...freshState(), sessionId: id, sessionUnconfirmed: true },
      "p",
      {
        cwd: "/dir",
      },
    ).catch((e) => e);
    expect(caught.sessionMissing).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });
});

const DENIAL_TEXT = "Permission denied because no interactive user response was available.";

// Usefulness: verifies requirement "a denied shell call shows in the result of the turn" (issue #713): the turn stays ok and its result flags the denial, which no other field carries.
test("copilot worker result flags a turn whose assistant text reports a denied shell call", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      `{"type":"assistant.message","data":{"content":${JSON.stringify(`The command failed: ${DENIAL_TEXT}`)}}}`,
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result.shellDenied).toBe(true);
  expect(role.shellDenied).toBeUndefined();
});

// Usefulness: verifies the flag does not appear on a turn with no denial, and that a flag from an earlier turn does not carry over.
test("copilot worker result carries no denial flag after a turn with no denial", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec)
    .mockResolvedValueOnce({
      stdout: [
        `{"type":"assistant.message","data":{"content":${JSON.stringify(`${DENIAL_TEXT}\nConclusion: done\nWhy: ok\nBlockers: none`)}}}`,
        '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
      ].join("\n"),
      stderr: "",
    })
    .mockResolvedValueOnce({
      stdout: [
        `{"type":"assistant.message","data":{"content":${JSON.stringify("Conclusion: all tests pass\nWhy: ok\nBlockers: none")}}}`,
        '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
      ].join("\n"),
      stderr: "",
    });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const first = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });
  const second = await runChild({ role, roleName: "worker", prompt: "again", cwd: "/dir" });

  expect(first.shellDenied).toBe(true);
  expect(second.status).toBe("ok");
  expect(second).not.toHaveProperty("shellDenied");
});

const toolEvent = (type, data) => JSON.stringify({ type, data });
const toolStart = (toolCallId, toolName, extra = {}) =>
  toolEvent("tool.execution_start", { toolCallId, toolName, ...extra });
const toolComplete = (toolCallId, error) =>
  toolEvent("tool.execution_complete", { toolCallId, success: false, error });
const COPILOT_RESULT = '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}';

// Usefulness: verifies a refused shell call sets the flag from its own denial event when the assistant text does not repeat the denial (issue #2469, ADR 0303), so a parent is not left trusting a check that never ran. Without the change no field is set.
test("copilot worker result flags a refused shell call from its denial event", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-view", "view"),
      toolStart("call-shell", "powershell"),
      toolComplete("call-shell", {
        code: "denied",
        message: "Permission to run this tool was denied due to the following rules: shell",
      }),
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result.shellDenied).toBe(true);
  expect(role.shellDenied).toBeUndefined();
});

// Usefulness: verifies a refused non-shell tool call with no denial text carries no field (issue #2469, ADR 0303), because the flag states that a shell command was refused.
test("copilot worker result carries no shell denial for a refused non-shell tool", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-view", "view"),
      toolComplete("call-view", {
        code: "denied",
        message: "Permission to run this tool was denied",
      }),
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("shellDenied");
});

const DENIED = { code: "denied", message: "Permission to run this tool was denied" };

// Usefulness: verifies a denied completion is matched to its own call by tool call id and not to the nearest start event (issue #2469, ADR 0303), because a positional match flags the wrong tool in either direction. The first and the third case fail for a nearest-start match.
test.each([
  [
    "a denied shell call after a non-shell start",
    [
      toolStart("call-shell", "powershell"),
      toolStart("call-view", "view"),
      toolComplete("call-shell", DENIED),
    ],
    true,
  ],
  [
    "a denied non-shell call after a shell start",
    [
      toolStart("call-shell", "powershell"),
      toolStart("call-view", "view"),
      toolComplete("call-view", DENIED),
    ],
    false,
  ],
  [
    "a denied non-shell call before a shell start",
    [
      toolStart("call-view", "view"),
      toolStart("call-shell", "powershell"),
      toolComplete("call-view", DENIED),
    ],
    false,
  ],
  [
    "a denied shell call after a non-shell start in the other order",
    [
      toolStart("call-view", "view"),
      toolStart("call-shell", "powershell"),
      toolComplete("call-shell", DENIED),
    ],
    true,
  ],
])("copilot matches a denial to its own call for %s", async (_label, events, expected) => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      ...events,
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  if (expected) expect(result.shellDenied).toBe(true);
  else expect(result).not.toHaveProperty("shellDenied");
});

// Usefulness: verifies a refused write companion sets the field (issue #2469, ADR 0303), because it feeds a command to the shell. The refusal stream of the write companions is not observed.
test("copilot flags a refused shell write companion", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-write", "write_powershell"),
      toolComplete("call-write", DENIED),
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result.shellDenied).toBe(true);
});

// Usefulness: verifies a refused shell session helper carries no field even when its start carries a shell marker and its request is the shell permission kind (issue #2469, ADR 0303), because it starts no command.
test("copilot carries no shell denial for a refused shell session helper", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-read", "read_powershell", { shellToolInfo: { possiblePaths: [] } }),
      toolEvent("permission.requested", {
        permissionRequest: { kind: "shell", toolCallId: "call-read" },
      }),
      toolComplete("call-read", DENIED),
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("shellDenied");
});

// Usefulness: verifies an unknown tool name counts as a shell tool only when the stream marks its request as the shell permission kind (issue #2469, ADR 0303), so a renamed shell tool is still flagged.
test("copilot flags a denied call that the stream marks as the shell permission kind", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-future", "future_shell"),
      toolEvent("permission.requested", {
        permissionRequest: { kind: "shell", toolCallId: "call-future" },
      }),
      toolComplete("call-future", {
        code: "denied",
        message: "Permission to run this tool was denied",
      }),
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result.shellDenied).toBe(true);
});

// Usefulness: verifies a shell command that ran and failed is not reported as a denial (issue #2469, ADR 0303), because a nonzero exit means the command did run.
test("copilot carries no shell denial for a shell command that ran and failed", async () => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      toolStart("call-shell", "powershell"),
      toolComplete("call-shell", { code: "failure", message: "command exited with code 1" }),
      toolEvent("assistant.message", { content: "SHELL-FAILED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("shellDenied");
});

// Usefulness: verifies a malformed denial event, a missing tool call id, or a non-object field neither throws nor sets the field (issue #2469, ADR 0303), so an unreadable stream cannot fail a turn or raise a false signal.
test.each([
  [
    "a completion with no tool call id",
    [
      toolStart("call-shell", "powershell"),
      toolEvent("tool.execution_complete", { success: false, error: { code: "denied" } }),
    ],
  ],
  [
    "a completion whose error is not an object",
    [
      toolStart("call-shell", "powershell"),
      toolEvent("tool.execution_complete", {
        toolCallId: "call-shell",
        success: false,
        error: "denied",
      }),
    ],
  ],
  [
    "a completion whose data is not an object",
    [toolStart("call-shell", "powershell"), '{"type":"tool.execution_complete","data":"denied"}'],
  ],
  [
    "a start with no tool name",
    [toolStart("call-shell", undefined), toolComplete("call-shell", { code: "denied" })],
  ],
  [
    "a start with no tool name beside a shell marker",
    [
      toolStart("call-shell", undefined, { shellToolInfo: {} }),
      toolComplete("call-shell", { code: "denied" }),
    ],
  ],
  [
    "a start whose tool name is not a string beside a shell marker",
    [
      toolStart("call-shell", 7, { shellToolInfo: {} }),
      toolComplete("call-shell", { code: "denied" }),
    ],
  ],
  [
    "a start with no tool call id",
    [
      toolEvent("tool.execution_start", { toolName: "powershell" }),
      toolComplete("call-shell", { code: "denied" }),
    ],
  ],
  [
    "an unknown tool name with no shell marker",
    [toolStart("call-future", "future_tool"), toolComplete("call-future", { code: "denied" })],
  ],
])("copilot carries no shell denial for %s", async (_label, events) => {
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      ...events,
      toolEvent("assistant.message", { content: "SHELL-REFUSED" }),
      COPILOT_RESULT,
    ].join("\n"),
    stderr: "",
  });
  const role = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };

  const result = await runChild({ role, roleName: "worker", prompt: "run tests", cwd: "/dir" });

  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("shellDenied");
});

// Usefulness: a stored non-string id that reads as a UUID (an array of one) refuses the turn with the native `join` TypeError (code and message) and starts no CLI, so a malformed state is never read as a missing session that reruns as a first turn (#732). Other non-string values are not covered.
test("runCopilot refuses a UUID-shaped non-string unconfirmed session id with the native TypeError", async () => {
  await withCopilotHome(async () => {
    vi.mocked(exec).mockReset();
    const id = ["44444444-4444-4444-8444-444444444444"];
    const native = (() => {
      try {
        join("home", "session-state", id);
      } catch (err) {
        return err;
      }
    })();
    const state = { ...freshState(), sessionId: id, sessionUnconfirmed: true };

    const caught = await runCopilot(state, "p", { cwd: "/dir" }).catch((e) => e);

    expect(caught).toBeInstanceOf(TypeError);
    expect(caught.code).toBe("ERR_INVALID_ARG_TYPE");
    expect(caught.message).toBe(native.message);
    expect(caught.sessionMissing).toBeUndefined();
    expect(vi.mocked(exec)).not.toHaveBeenCalled();
  });
});

// The stream that Copilot CLI 1.0.106-2 wrote for a 529 from a local BYOK provider (issue #1323).
// The terminal `session.error` event carries the provider HTTP status. No live capacity reply
// confirmed the stream.
const sessionErrorLine = (statusCode, extra = {}) =>
  JSON.stringify({
    type: "session.error",
    data: {
      errorType: "query",
      message: "Failed to get response from the AI model; retried 5 times.",
      statusCode,
      originatingMessageId: "m-1",
      ...extra,
    },
  });

const copilotResultLine = JSON.stringify({
  type: "result",
  sessionId: "s-cap",
  exitCode: 1,
});

const capacityStream = (...events) => [...events, copilotResultLine].join("\n");

const capacityState = () => ({ kind: "copilot", sessionId: "s-cap", model: null, effort: null });

// Usefulness: verifies requirement "each adapter with a sourced capacity signal is marked transient" (issue #1323), so a parent retries without reading the error text.
test("copilot marks a provider capacity failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: capacityStream(sessionErrorLine(529)) }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies "consecutive capacity failures stay marked" (issue #1323): two capacity events still mark the turn.
test("copilot keeps the mark when consecutive error events are capacity", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: capacityStream(sessionErrorLine(529), sessionErrorLine(529)) }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies requirement "only the terminal failure decides" (issue #1323): a later error with another cause must not make a parent retry a real fault.
test("copilot does not mark a capacity event that a later error replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: capacityStream(sessionErrorLine(529), sessionErrorLine(500)) }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a retried 529 model call that a later event replaces is never marked (issue #1323), because only the terminal session error decides.
test("copilot does not mark a retried model call failure without a capacity session error", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({
      stdout: capacityStream(
        JSON.stringify({ type: "model.call_failure", data: { statusCode: 529 } }),
        sessionErrorLine(500),
      ),
    }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a non-capacity reply is never marked (issue #1323), because a wrong mark makes a parent retry a real fault.
test.each([
  ["a provider 503", sessionErrorLine(503)],
  ["an auth failure", sessionErrorLine(401, { errorType: "authentication" })],
  ["a session error with no status", JSON.stringify({ type: "session.error", data: {} })],
  [
    "a message that quotes the capacity text",
    JSON.stringify({
      type: "assistant.message",
      data: { content: "Failed to get response from the AI model; Last error: 529" },
    }),
  ],
])("copilot does not mark %s transient", async (_name, line) => {
  vi.mocked(exec).mockRejectedValueOnce(copilotFailure({ stdout: capacityStream(line) }));

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a capacity stream on a timeout, a cancel, or a signal is never marked (issue #1323), because that turn fails for another reason.
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
  ["a signal", { isTerminated: true }],
])("copilot does not mark a capacity stream on %s", async (_name, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({ stdout: capacityStream(sessionErrorLine(529)), ...overrides }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a broken final line keeps the earlier capacity event decisive (issue #1323), so a truncated tail cannot hide an overload.
test("copilot keeps the mark when the final line is truncated", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    copilotFailure({
      stdout: `${sessionErrorLine(529)}\n{"type":"session.error","data":{"statusCo`,
    }),
  );

  const caught = await runCopilot(capacityState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// The literal extension and workflow tools whose code execution bypasses both the shell deny rule
// and the browser tool exclusions under --allow-all (ADR 0316).
const DENIED_CODE_EXEC_TOOLS = [
  "extensions_manage",
  "extensions_reload",
  "dynamic_workflows_manage",
  "run_dynamic_workflow",
];

// The literal excluded tools of the installed CLI for --worker-no-shell: `lsp` starts the language
// server the operator configured, the four extension and workflow tools run arbitrary Node.js code
// that can spawn a process, and `computer-use-exec_js` can open or drive desktop apps (ADR 0243,
// ADR 0316). `computer-use-exec_js_reset` only resets sandbox state and stays allowed here.
const DENIED_SHELL_EXCLUDED_TOOLS = ["lsp", ...DENIED_CODE_EXEC_TOOLS, "computer-use-exec_js"];

// Usefulness: verifies every built-in process-launch tool of the installed CLI reaches its deny on
// a first and on a resumed worker turn, alongside --allow-all and with no --allow-tool (ADR 0243,
// ADR 0316).
test("copilot denies every process-launch tool on first and resumed worker turns", async () => {
  for (const sessionId of [null, "copilot-sess-1"]) {
    // A first turn pre-assigns its id, so the mock answers with the id the argv named.
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const at = argv.indexOf("--session-id");
      return {
        stdout: [
          '{"type":"assistant.message","data":{"content":"copilot response"}}',
          `{"type":"result","sessionId":${JSON.stringify(at === -1 ? "copilot-sess-1" : argv[at + 1])},"exitCode":0}`,
        ].join("\n"),
        stderr: "",
      };
    });

    const state = { kind: "copilot", sessionId, model: null, effort: null };
    await runCopilot(state, "copilot prompt", { cwd: "/dir", readOnly: false, noShell: true });

    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    expect(flagValues(args, "--deny-tool")).toEqual(["shell"]);
    expect(args.filter((arg) => arg === "--excluded-tools")).toHaveLength(1);
    expect(flagValues(args, "--excluded-tools")).toEqual(DENIED_SHELL_EXCLUDED_TOOLS);
    expect(args).not.toContain("computer-use-exec_js_reset");
    expect(args).toContain("--allow-all");
    expect(args).not.toContain("--allow-tool");
    expect(args).not.toContain("--allow-all-tools");

    const sessionAt = args.indexOf("--session-id");
    expect(sessionAt).toBeGreaterThan(-1);
    if (sessionId !== null) expect(args[sessionAt + 1]).toBe(sessionId);
  }
});

// Usefulness: verifies a turn without the policy passes no shell denial, so the argv of every other
// turn is unchanged.
test("copilot passes no shell denial without the policy", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"copilot response"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  await runCopilot(state, "copilot prompt", { cwd: "/dir", readOnly: false });

  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  expect(args).toContain("--allow-all");
  expect(args).not.toContain("--allow-tool");
  expect(args).not.toContain("shell");
  expect(args).not.toContain("--excluded-tools");
  expect(args).not.toContain("--disable-mcp-server");
});

// The literal browser tools of the installed CLI, written out here rather than read from the
// source, so removing any one name fails this test: the 3 built-in web tools, the 7 tools of the
// built-in Browser Use and Computer Use plugins, and the 4 extension and workflow tools whose
// JavaScript execution can fetch URLs directly (ADR 0244, ADR 0316). The exclusion targets those
// tools by name, so an operator MCP server that uses the same server name keeps its own tools.
const DENIED_BROWSER_TOOLS = [
  "web_fetch",
  "web_search",
  "fetch_copilot_cli_documentation",
  "browser-use-list_browser",
  "browser-use-list_tabs",
  "browser-use-manage_tab",
  "browser-use-manage_user_tab",
  "browser-use-run_javascript",
  "computer-use-exec_js",
  "computer-use-exec_js_reset",
  ...DENIED_CODE_EXEC_TOOLS,
];

/** The values one repeatable flag carries, up to the next flag. */
function flagValues(args, flag) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== flag) continue;
    for (let j = i + 1; j < args.length && !args[j].startsWith("--"); j++) values.push(args[j]);
  }
  return values;
}

// Usefulness: verifies every built-in browser tool of the installed CLI is excluded on a first
// worker turn and on a resumed one, alongside --allow-all and without disabling a server, so an
// operator MCP server of the same name keeps its own tools (ADR 0244, ADR 0316).
test("copilot excludes every built-in browser tool without disabling a server", async () => {
  for (const sessionId of [null, "copilot-sess-1"]) {
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const at = argv.indexOf("--session-id");
      return {
        stdout: [
          '{"type":"assistant.message","data":{"content":"copilot response"}}',
          `{"type":"result","sessionId":${JSON.stringify(at === -1 ? "copilot-sess-1" : argv[at + 1])},"exitCode":0}`,
        ].join("\n"),
        stderr: "",
      };
    });

    const state = { kind: "copilot", sessionId, model: null, effort: null };
    await runCopilot(state, "copilot prompt", { cwd: "/dir", readOnly: false, noBrowser: true });

    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    expect(args.filter((arg) => arg === "--excluded-tools")).toHaveLength(1);
    expect(flagValues(args, "--excluded-tools")).toEqual(DENIED_BROWSER_TOOLS);
    expect(flagValues(args, "--deny-tool")).toEqual([]);
    expect(args).not.toContain("--disable-mcp-server");
    expect(args).not.toContain("--disable-builtin-mcps");
    expect(args).toContain("--allow-all");
    expect(args).not.toContain("--allow-tool");
  }
});

// Usefulness: verifies both opt-in policies combine into exactly one --excluded-tools flag with
// the full deduplicated literal list on both fresh and resumed worker turns, alongside --allow-all,
// so turning on the browser deny never drops or duplicates the shell deny (ADR 0244, ADR 0316).
test("copilot combines the shell and browser denials on first and resumed worker turns", async () => {
  const expectedCombined = [
    "lsp",
    "extensions_manage",
    "extensions_reload",
    "dynamic_workflows_manage",
    "run_dynamic_workflow",
    "computer-use-exec_js",
    "web_fetch",
    "web_search",
    "fetch_copilot_cli_documentation",
    "browser-use-list_browser",
    "browser-use-list_tabs",
    "browser-use-manage_tab",
    "browser-use-manage_user_tab",
    "browser-use-run_javascript",
    "computer-use-exec_js_reset",
  ];
  for (const sessionId of [null, "copilot-sess-1"]) {
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const at = argv.indexOf("--session-id");
      return {
        stdout: [
          '{"type":"assistant.message","data":{"content":"copilot response"}}',
          `{"type":"result","sessionId":${JSON.stringify(at === -1 ? "copilot-sess-1" : argv[at + 1])},"exitCode":0}`,
        ].join("\n"),
        stderr: "",
      };
    });

    const state = { kind: "copilot", sessionId, model: null, effort: null };
    await runCopilot(state, "copilot prompt", {
      cwd: "/dir",
      readOnly: false,
      noShell: true,
      noBrowser: true,
    });

    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    expect(flagValues(args, "--deny-tool")).toEqual(["shell"]);
    expect(args.filter((arg) => arg === "--excluded-tools")).toHaveLength(1);
    const exclAt = args.indexOf("--excluded-tools");
    expect(args.slice(exclAt + 1, exclAt + 1 + expectedCombined.length)).toEqual(expectedCombined);
    const afterExcl = args[exclAt + 1 + expectedCombined.length];
    expect(afterExcl === undefined || afterExcl.startsWith("--")).toBe(true);
    expect(args).not.toContain("--disable-mcp-server");
    expect(args).not.toContain("--disable-builtin-mcps");
    expect(args).toContain("--allow-all");
    expect(args).not.toContain("--allow-tool");
    expect(args).not.toContain("--allow-all-tools");
  }
});

// Usefulness: verifies Copilot reviewer and orchestrator turns keep --deny-tool write and pass no
// allow flag on both fresh and resumed sessions when dispatched through runChild (ADR 0316).
test.each([
  ["reviewer", null],
  ["reviewer", "copilot-ro-1"],
  ["orchestrator", null],
  ["orchestrator", "copilot-ro-1"],
])(
  "copilot %s turn (session %s) keeps --deny-tool write and passes no allow flag",
  async (roleName, sessionId) => {
    vi.mocked(exec).mockReset();
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const at = argv.indexOf("--session-id");
      return {
        stdout: [
          '{"type":"assistant.message","data":{"content":"ok"}}',
          `{"type":"result","sessionId":${JSON.stringify(at === -1 ? "copilot-ro-1" : argv[at + 1])},"exitCode":0}`,
        ].join("\n"),
        stderr: "",
      };
    });
    const role = { kind: "copilot", sessionId, model: null, effort: null };
    const result = await runChild({ role, roleName, prompt: "check", cwd: "/dir" });
    expect(result.status).toBe("ok");
    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    expect(flagValues(args, "--deny-tool")).toEqual(["write"]);
    expect(args).not.toContain("--allow-all");
    expect(args).not.toContain("--allow-tool");
    expect(args).not.toContain("--allow-all-tools");
  },
);

// Usefulness: verifies Copilot leaves contextTokens absent because its usage is session-cumulative.
test("copilot leaves contextTokens unset", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [
      '{"type":"assistant.message","data":{"content":"copilot response"}}',
      '{"type":"result","sessionId":"copilot-sess-1","exitCode":0,"usage":{"premiumRequests":1}}',
    ].join("\n"),
    stderr: "",
  });

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  await runCopilot(state, "copilot prompt", { cwd: "/dir", readOnly: true });

  expect(state.contextTokens).toBeUndefined();
});

// Usefulness: verifies a terminal session.error that names an unavailable model sets refusedModel
// and bounds the error so the event stream does not leak.
test("copilot sets refusedModel for an unavailable model and bounds the error", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = [
    JSON.stringify({
      type: "session.start",
      data: {
        sessionId: "copilot-sess-1",
        context: { cwd: "/home/user/project", gitRoot: "/home/user/project" },
        selectedModel: "no-such-model-xyz-999",
      },
    }),
    JSON.stringify({ type: "session.skills_loaded", data: { skills: ["example-skill"] } }),
    JSON.stringify({
      type: "session.error",
      data: {
        errorType: "query",
        message: 'Execution failed: Model "no-such-model-xyz-999" is not available.',
      },
    }),
    JSON.stringify({ type: "result", sessionId: "copilot-sess-1", exitCode: 1 }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.\n\n" + stdout, {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);

  const state = { kind: "copilot", sessionId: null, model: "no-such-model-xyz-999", effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught).toBe(err);
  expect(caught.refusedModel).toBe("no-such-model-xyz-999");
  expect(caught.message).toContain(
    'Execution failed: Model "no-such-model-xyz-999" is not available.',
  );
  expect(caught.message).toContain("stdout bytes");
  expect(caught.message).not.toContain("example-skill");
  expect(caught.message).not.toContain("session.start");
  expect(caught.message).not.toContain("/home/user/project");
});

// Usefulness: verifies refusal-shaped text outside a terminal session.error does not set refusedModel.
test("copilot does not mark refusal text in assistant content or tool output", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = [
    JSON.stringify({
      type: "assistant.message",
      data: { content: 'Execution failed: Model "gpt-6.1" is not available.' },
    }),
    JSON.stringify({
      type: "tool.execution_complete",
      data: { output: 'Execution failed: Model "gpt-6.1" is not available.' },
    }),
    JSON.stringify({
      type: "session.error",
      data: { errorType: "query", message: "other failure" },
    }),
    JSON.stringify({ type: "result", sessionId: "copilot-sess-1", exitCode: 1 }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.", {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);

  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("other failure");
  expect(caught.message).not.toContain("assistant.message");
});

// Usefulness: verifies an earlier refusal followed by another terminal cause is not marked.
test("copilot does not mark an earlier refusal when a later terminal error differs", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = [
    JSON.stringify({
      type: "session.error",
      data: { message: 'Execution failed: Model "no-such-model-xyz-999" is not available.' },
    }),
    JSON.stringify({ type: "session.error", data: { message: "network timeout" } }),
    JSON.stringify({ type: "result", sessionId: "copilot-sess-1", exitCode: 1 }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.", {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("network timeout");
});

// Usefulness: verifies timeout, cancel, and signal do not set refusedModel or leak stream.
test("copilot does not mark refusal on timeout, cancel, or signal", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = JSON.stringify({
    type: "session.error",
    data: { message: 'Execution failed: Model "no-such-model-xyz-999" is not available.' },
  });
  for (const [overrides, name] of [
    [{ timedOut: true, isCanceled: false, isTerminated: false }, "timed out"],
    [{ timedOut: false, isCanceled: true, isTerminated: false }, "canceled"],
    [{ timedOut: false, isCanceled: false, isTerminated: true, signal: "SIGTERM" }, "SIGTERM"],
  ]) {
    const err = new ExecError("copilot failed", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      ...overrides,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir", timeout: 1000 }).catch(
      (e) => e,
    );
    expect(caught.refusedModel).toBeUndefined();
    expect(caught.message).toContain(name);
    expect(caught.message).not.toContain("session.error");
    expect(caught.message).not.toContain("no-such-model-xyz-999 is not available");
  }
});

// Usefulness: verifies a failure with no terminal session.error reports exit code and no stream text.
test("copilot reports exit code only when no terminal session.error exists", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = [
    JSON.stringify({
      type: "session.start",
      data: { sessionId: "s", context: { cwd: "/home/user/project" } },
    }),
    JSON.stringify({ type: "session.skills_loaded", data: { skills: ["example-skill"] } }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.\n\n" + stdout, {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "some stderr",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("exited with code 1");
  expect(caught.message).toContain("no Copilot session.error");
  expect(caught.message).not.toContain("example-skill");
  expect(caught.message).not.toContain("/home/user/project");
  expect(caught.message).not.toContain("session.start");
});

// Usefulness: verifies malformed terminal error data does not throw and does not mark refusal.
test("copilot ignores malformed session.error data", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  for (const data of [
    null,
    "oops",
    { message: 42 },
    { message: { text: 'Execution failed: Model "m" is not available.' } },
  ]) {
    const stdout = JSON.stringify({ type: "session.error", data });
    const err = new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
    expect(caught.refusedModel).toBeUndefined();
    expect(caught.message).not.toContain('"type":"session.error"');
    expect(caught.message).not.toContain("secret");
  }
});

// Usefulness: verifies capacity mark and saved-session rules stay unchanged on refusal-shaped failures.
test("copilot keeps capacity and saved-session behavior when refusal is marked", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const sessionId = "copilot-sess-cap";
  const stdout = [
    JSON.stringify({ type: "session.error", data: { statusCode: 529, message: "overloaded" } }),
    JSON.stringify({ type: "result", sessionId, exitCode: 1 }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.", {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: null, model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.transient).toBe("capacity");
  expect(caught.refusedModel).toBeUndefined();
  expect(state.sessionId).toBe(sessionId);
});

// Usefulness: verifies non-exit-1 refusal event does not set refusedModel.
test("copilot does not mark refusal when exit code is not 1", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = JSON.stringify({
    type: "session.error",
    data: { message: 'Execution failed: Model "no-such-model-xyz-999" is not available.' },
  });
  const err = new ExecError("copilot exited with code 2.", {
    command: "copilot",
    exitCode: 2,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
});

// Usefulness: verifies terminal message paths are cleaned from the error.
test("copilot cleans local paths from terminal error message", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = JSON.stringify({
    type: "session.error",
    data: { message: "Execution failed: bad config at /home/user/project/copilot/config.json" },
  });
  const err = new ExecError("copilot exited with code 1.", {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/home/user/project" }).catch((e) => e);
  expect(caught.message).not.toContain("/home/user/project");
  expect(caught.message).toContain("[path]");
});

// Usefulness: verifies refusal text in assistant message with no session.error sets nothing.
test("copilot ignores refusal text in assistant message with no session error", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const stdout = [
    JSON.stringify({
      type: "assistant.message",
      data: { content: 'Execution failed: Model "gpt-6.1" is not available.' },
    }),
    JSON.stringify({ type: "result", sessionId: "copilot-sess-1", exitCode: 1 }),
  ].join("\n");
  const err = new ExecError("copilot exited with code 1.", {
    command: "copilot",
    exitCode: 1,
    stdout,
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
  });
  vi.mocked(exec).mockRejectedValueOnce(err);
  const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
  const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
  expect(caught.refusedModel).toBeUndefined();
});

// Usefulness: verifies secret value crossing the cut is redacted before bounding.
test("copilot redacts secret before cut", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const key = "AGENT_LOOP_TEST_SECRET";
  const value = "SECRET_VALUE_12345678";
  const prev = process.env[key];
  process.env[key] = value;
  try {
    const message = "x".repeat(480) + value + " tail";
    const stdout = JSON.stringify({ type: "session.error", data: { message } });
    const err = new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
    expect(caught.message).not.toContain(value);
    expect(caught.message).not.toContain("SECRET_VALUE");
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
});

// Usefulness: verifies refusal match is anchored at both ends.
test("copilot does not mark refusal text with prefix or suffix", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  for (const message of [
    'WARNING: Execution failed: Model "no-such-model-xyz-999" is not available.',
    'Execution failed: Model "no-such-model-xyz-999" is not available. Please retry.',
  ]) {
    const stdout = JSON.stringify({ type: "session.error", data: { message } });
    const err = new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
    expect(caught.refusedModel).toBeUndefined();
  }
});

// Usefulness: verifies path cleaner keeps message text and redacts local paths.
test("copilot cleans local path forms and preserves safe text", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const { resolve } = await import("node:path");
  const prevHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = "/home/example user/.copilot";
  const cwd = "/home/user/project";
  const spacedRoot = resolve(cwd, process.env.COPILOT_HOME);
  const makeErr = (message) =>
    new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout: JSON.stringify({ type: "session.error", data: { message } }),
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
  try {
    const cases = [
      {
        name: "quoted spaced workspace",
        message: 'open "/home/user/project/my dir/sub dir/file.txt" now',
        expected: 'open "[path]" now',
      },
      {
        name: "double-slash host path",
        message: "open //example.invalid/share/file.txt now",
        expected: "open [path] now",
      },
      {
        name: "angle-bracket name kept",
        message: "open report<draft>.json now",
        expected: "open report<draft>.json now",
      },
      {
        name: "known root keeps cause",
        message: "cannot read /home/user/project/a.json because access is denied",
        expected: "cannot read [path] because access is denied",
      },
      {
        name: "outside root",
        message: "at /opt/example/lib/index.js failed",
        expected: "at [path] failed",
      },
      { name: "tilde", message: "open ~/x/y now", expected: "open [path] now" },
      { name: "drive backslash", message: "C:\\Users\\user\\p\\a.js bad", expected: "[path] bad" },
      { name: "drive slash", message: "c:/Users/user/p bad", expected: "[path] bad" },
      { name: "unc", message: "\\\\srv\\share\\a bad", expected: "[path] bad" },
      { name: "file url", message: "file:///home/user/a.js:3 bad", expected: "[path] bad" },
      {
        name: "quoted spaced unknown",
        message: "open '/opt/my dir/a.json' failed",
        expected: "open '[path]' failed",
      },
      {
        name: "spaced known root",
        message: "path " + spacedRoot + "/a.json denied",
        expected: "path [path] denied",
      },
      { name: "path prefix kept", message: "path:/home/user/z", expected: "path:[path]" },
      {
        name: "https kept",
        message: "see https://example.com/docs/a for it",
        expected: "see https://example.com/docs/a for it",
      },
      {
        name: "model and words kept",
        message: "Model vendor/model-x and/or a / b",
        expected: "Model vendor/model-x and/or a / b",
      },
      { name: "file colon kept", message: "file: not found", expected: "file: not found" },
    ];
    for (const c of cases) {
      const err = makeErr(c.message);
      vi.mocked(exec).mockRejectedValueOnce(err);
      const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
      const caught = await runCopilot(state, "prompt", { cwd }).catch((e) => e);
      const bytes = Buffer.byteLength(err.stdout, "utf8");
      const want =
        "copilot exited with code 1: " +
        c.expected +
        " (" +
        bytes +
        " stdout bytes, 0 stderr bytes)";
      expect(caught.message, c.name).toBe(want);
    }
  } finally {
    if (prevHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prevHome;
  }
});

// Usefulness: verifies secret value crossing the cut is redacted before bounding.
test("copilot redacts secret before cut", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const key = "AGENT_LOOP_TEST_SECRET";
  const value = "SECRET_VALUE_12345678";
  const prev = process.env[key];
  process.env[key] = value;
  try {
    const message = "x".repeat(480) + value + " tail";
    const stdout = JSON.stringify({ type: "session.error", data: { message } });
    const err = new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
    expect(caught.message).not.toContain(value);
    expect(caught.message).not.toContain("SECRET_VALUE");
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
});

// Usefulness: verifies refusal match is anchored at both ends.
test("copilot does not mark refusal text with prefix or suffix", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  for (const message of [
    'WARNING: Execution failed: Model "no-such-model-xyz-999" is not available.',
    'Execution failed: Model "no-such-model-xyz-999" is not available. Please retry.',
  ]) {
    const stdout = JSON.stringify({ type: "session.error", data: { message } });
    const err = new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout,
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
    vi.mocked(exec).mockRejectedValueOnce(err);
    const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
    const caught = await runCopilot(state, "prompt", { cwd: "/dir" }).catch((e) => e);
    expect(caught.refusedModel).toBeUndefined();
  }
});

// Usefulness: verifies path cleaner keeps message text and redacts local paths.
test("copilot cleans local path forms and preserves safe text", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const { resolve } = await import("node:path");
  const prevHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = "/home/example user/.copilot";
  const cwd = "/home/user/project";
  const spacedRoot = resolve(cwd, process.env.COPILOT_HOME);
  const makeErr = (message) =>
    new ExecError("copilot exited with code 1.", {
      command: "copilot",
      exitCode: 1,
      stdout: JSON.stringify({ type: "session.error", data: { message } }),
      stderr: "",
      timedOut: false,
      isCanceled: false,
      isTerminated: false,
    });
  try {
    const cases = [
      {
        name: "known root keeps cause",
        message: "cannot read /home/user/project/a.json because access is denied",
        expected: "cannot read [path] because access is denied",
      },
      {
        name: "outside root",
        message: "at /opt/example/lib/index.js failed",
        expected: "at [path] failed",
      },
      { name: "tilde", message: "open ~/x/y now", expected: "open [path] now" },
      { name: "drive backslash", message: "C:\\Users\\user\\p\\a.js bad", expected: "[path] bad" },
      { name: "drive slash", message: "c:/Users/user/p bad", expected: "[path] bad" },
      { name: "unc", message: "\\\\srv\\share\\a bad", expected: "[path] bad" },
      { name: "file url", message: "file:///home/user/a.js:3 bad", expected: "[path] bad" },
      {
        name: "quoted spaced unknown",
        message: "open '/opt/my dir/a.json' failed",
        expected: "open '[path]' failed",
      },
      {
        name: "spaced known root",
        message: "path " + spacedRoot + "/a.json denied",
        expected: "path [path] denied",
      },
      { name: "path prefix kept", message: "path:/home/user/z", expected: "path:[path]" },
      {
        name: "https kept",
        message: "see https://example.com/docs/a for it",
        expected: "see https://example.com/docs/a for it",
      },
      {
        name: "model and words kept",
        message: "Model vendor/model-x and/or a / b",
        expected: "Model vendor/model-x and/or a / b",
      },
      { name: "file colon kept", message: "file: not found", expected: "file: not found" },
    ];
    for (const c of cases) {
      vi.mocked(exec).mockRejectedValueOnce(makeErr(c.message));
      const state = { kind: "copilot", sessionId: "copilot-sess-1", model: null, effort: null };
      const caught = await runCopilot(state, "prompt", { cwd }).catch((e) => e);
      expect(caught.message, c.name).toContain(c.expected);
    }
  } finally {
    if (prevHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prevHome;
  }
});
