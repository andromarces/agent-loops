import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import {
  carryEarlierEvents,
  earlierMode,
  earlierReportFormat,
  earlierSessionPromptBytes,
  followUpsFromTranscript,
  latestChildReportFromTranscript,
  latestWorkerReportFromTranscript,
  readContinuation,
  resolveMode,
  resolveReportFormat,
  resolveReviewerSandbox,
  resolveSessionPromptBytes,
  restoreSessions,
  verifyResolvedModels,
} from "../../src/lib/continuation.mjs";
import { runProbeTurn } from "../../src/child-turn.mjs";
import { workerRateLimitedResetAtFromData } from "../../src/lib/refusal.mjs";
import { sha256 } from "../../src/lib/hash.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

// Value that the mocked `readFile` throws while `active`; otherwise it reads the real file.
const readControl = vi.hoisted(() => ({ active: false, value: undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFile: vi.fn(async (...args) => {
      if (readControl.active) {
        throw readControl.value;
      }
      return actual.readFile(...args);
    }),
  };
});

const CWD = resolve("work-tree");

function transcript(overrides = {}) {
  return {
    task: "t",
    cwd: CWD,
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: "o-1" },
      worker: { kind: "claude", model: "opus", effort: "high", sessionId: "w-1" },
      reviewer: { kind: "agy", model: null, effort: null, sessionId: null },
    },
    ...overrides,
  };
}

function roles(overrides = {}) {
  return {
    orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
    worker: { kind: "claude", model: "opus", effort: "high", sessionId: null },
    reviewer: { kind: "agy", model: null, effort: null, sessionId: null },
    ...overrides,
  };
}

async function readJson(value) {
  const dir = await mkdtemp(join(tmpdir(), "continuation-test-"));
  try {
    const path = join(dir, "run.json");
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
    return await readContinuation(path);
  } finally {
    await removePath(dir);
  }
}

// Usefulness: the earlier session ids reach the new roles; a role that never ran
// keeps a null id and starts a new session.
test("restoreSessions copies the earlier session ids", () => {
  const next = roles();
  restoreSessions(next, transcript(), CWD);
  expect(next.orchestrator.sessionId).toBe("o-1");
  expect(next.worker.sessionId).toBe("w-1");
  expect(next.reviewer.sessionId).toBeNull();
});

// Usefulness: an id that the earlier run never confirmed stays unconfirmed after a continuation, so
// the adapter still verifies its owner before a resume (issue #395). A confirmed id restores none.
test("restoreSessions keeps the unconfirmed mark of a restored session id", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.sessionUnconfirmed = true;
  restoreSessions(next, earlier, CWD);
  expect(next.worker.sessionUnconfirmed).toBe(true);
  expect(next.orchestrator.sessionUnconfirmed).toBeUndefined();
});

// Usefulness: a mark that is not a boolean cannot switch the ownership check off by accident
// (issue #395).
test("readContinuation rejects an unconfirmed mark that is not a boolean", async () => {
  const bad = transcript();
  bad.roles.worker.sessionUnconfirmed = "no";
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: the replaced mark of a canceled run reaches the new role with its id, so the next worker
// turn sends the preamble to the replacement conversation (#587). A role with no id restores none.
test("restoreSessions keeps the replaced mark of a restored session id", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.conversationReplaced = true;
  earlier.roles.reviewer.conversationReplaced = true;
  restoreSessions(next, earlier, CWD);
  expect(next.worker.conversationReplaced).toBe(true);
  expect(next.reviewer.conversationReplaced).toBeUndefined();
  expect(next.orchestrator.conversationReplaced).toBeUndefined();
});

// Usefulness: the body-edit pending mark reaches the new worker role with its session id, so a continued run sends the rules on the next resumed turn. A worker with no id, and a reviewer with an id, restore none: the mark is worker-only and session-bound.
test("restoreSessions keeps the body-edit pending mark only for a worker session id", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.bodyEditRulesPending = true;
  earlier.roles.reviewer.sessionId = "r-1";
  earlier.roles.reviewer.bodyEditRulesPending = true;
  restoreSessions(next, earlier, CWD);
  expect(next.worker.bodyEditRulesPending).toBe(true);
  expect(next.reviewer.bodyEditRulesPending).toBeUndefined();

  const nextNoId = roles();
  const earlierNoId = transcript();
  earlierNoId.roles.worker.sessionId = null;
  earlierNoId.roles.worker.bodyEditRulesPending = true;
  restoreSessions(nextNoId, earlierNoId, CWD);
  expect(nextNoId.worker.sessionId).toBeNull();
  expect(nextNoId.worker.bodyEditRulesPending).toBeUndefined();
});

// Usefulness: a body-edit pending mark that is not a boolean is refused, so a crafted value cannot reach the prompt choice.
test("readContinuation rejects a body-edit pending mark that is not a boolean", async () => {
  const bad = transcript();
  bad.roles.worker.bodyEditRulesPending = "yes";
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: a mark that is not a boolean is refused, so a crafted value cannot reach the prompt choice (#587).
test("readContinuation rejects a replaced mark that is not a boolean", async () => {
  const bad = transcript();
  bad.roles.worker.conversationReplaced = "yes";
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: the task record names a conversation, so a continued run keeps it only with the
// session id it names and leaves the init task out of that conversation (#826). A bad value is refused.
test("restoreSessions keeps a task record only for the session id it names", async () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.taskSentTo = earlier.roles.worker.sessionId;
  earlier.roles.reviewer.taskSentTo = "another-session";
  restoreSessions(next, earlier, CWD);
  expect(next.worker.taskSentTo).toBe(earlier.roles.worker.sessionId);
  expect(next.reviewer.taskSentTo).toBeUndefined();

  const bad = transcript();
  bad.roles.worker.taskSentTo = true;
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: a session id is valid only for the CLI that made it, so a changed
// role kind is refused, and the refusal names the role and both kinds.
test("restoreSessions rejects a changed role kind", () => {
  const next = roles({ worker: { kind: "codex", model: "opus", sessionId: null } });
  expect(() => restoreSessions(next, transcript(), CWD)).toThrow(
    "worker was claude in the earlier run, not codex",
  );
});

// Usefulness: agy and antigravity name the same CLI, so the alias is not a change.
test("restoreSessions treats the antigravity alias as agy", () => {
  const next = roles({ reviewer: { kind: "agy", model: null, sessionId: null } });
  const earlier = transcript();
  earlier.roles.reviewer.kind = "antigravity";
  expect(() => restoreSessions(next, earlier, CWD)).not.toThrow();
});

// Usefulness: a changed model is refused, and an unset model equals an unset model.
test("restoreSessions rejects a changed model", () => {
  const next = roles({ worker: { kind: "claude", model: "sonnet", sessionId: null } });
  expect(() => restoreSessions(next, transcript(), CWD)).toThrow(
    'worker model was "opus" in the earlier run, not "sonnet"',
  );
  const unset = roles({ worker: { kind: "claude", model: null, sessionId: null } });
  expect(() => restoreSessions(unset, transcript(), CWD)).toThrow("not (omitted)");
});

// Usefulness: a provider keeps a session per project directory, so another
// work tree is refused.
test("restoreSessions rejects a different work tree", () => {
  expect(() => restoreSessions(roles(), transcript(), resolve("other"))).toThrow(
    "earlier run used --cwd",
  );
});

// Usefulness: a refused continuation leaves no role half-restored.
test("restoreSessions changes no role when it rejects", () => {
  const next = roles({ reviewer: { kind: "codex", model: null, sessionId: null } });
  expect(() => restoreSessions(next, transcript(), CWD)).toThrow();
  expect(next.orchestrator.sessionId).toBeNull();
  expect(next.worker.sessionId).toBeNull();
});

function refusalTranscript() {
  const earlier = transcript();
  return {
    ...earlier,
    exitCode: 1,
    events: [
      { type: "action", action: { action: "run_reviewer" } },
      {
        type: "result",
        role: "reviewer",
        result: { status: "error", refusal: "provider-safety" },
      },
      { type: "action", action: { action: "abort", reason: "provider safety" } },
      { type: "gate" },
    ],
  };
}

// Usefulness: a reviewer CLI or model change continues a refusal, clears the reviewer session, and
// records the change like set-model. Not redundant: no other test covers the continuation exception.
test("restoreSessions allows and records a reviewer change after a provider-safety refusal", () => {
  const earlier = refusalTranscript();
  earlier.roles.reviewer = {
    ...earlier.roles.reviewer,
    sessionId: "r-1",
    sessionUnconfirmed: true,
    conversationReplaced: true,
    resolvedModel: "gemini-3-pro",
  };
  const next = roles({
    reviewer: { kind: "claude", model: "sonnet", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.reviewer).toMatchObject({
    kind: "claude",
    model: "sonnet",
    effort: "high",
    sessionId: null,
  });
  expect(next.reviewer.sessionUnconfirmed).toBeUndefined();
  expect(next.reviewer.conversationReplaced).toBeUndefined();
  expect(next.reviewer.taskSentTo).toBeUndefined();
  expect(next.reviewer.resolvedModel).toBeUndefined();
  expect(changes.cliChanges).toEqual([
    { role: "reviewer", from: "agy", to: "claude", at: expect.any(String) },
  ]);
  expect(changes.modelChanges).toEqual([
    { role: "reviewer", from: null, to: "sonnet", at: expect.any(String) },
  ]);
  expect(next.orchestrator.sessionId).toBe("o-1");
  expect(next.worker.sessionId).toBe("w-1");
});

// Usefulness: a model change on the same CLI also continues after the refusal and clears the
// session. Not redundant: the CLI-change case above does not cover the model-only path.
test("restoreSessions allows a reviewer model change after a provider-safety refusal", () => {
  const earlier = refusalTranscript();
  earlier.roles.reviewer = { ...earlier.roles.reviewer, sessionId: "r-1" };
  const next = roles({
    reviewer: { kind: "agy", model: "gemini-3-flash", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.reviewer).toMatchObject({
    model: "gemini-3-flash",
    effort: "high",
    sessionId: null,
  });
  expect(changes.modelChanges).toEqual([
    { role: "reviewer", from: null, to: "gemini-3-flash", at: expect.any(String) },
  ]);
  expect(changes.cliChanges).toBeUndefined();
});

// Usefulness: an effort-only reviewer change would resend the same prompt to the same CLI and
// model, so it is refused even after the refusal. Not redundant: no other test covers effort alone.
test("restoreSessions refuses an effort-only reviewer change after a refusal", () => {
  const earlier = refusalTranscript();
  earlier.roles.reviewer = {
    ...earlier.roles.reviewer,
    model: "gemini-3-pro",
    effort: null,
    sessionId: "r-1",
  };
  const next = roles({
    reviewer: { kind: "agy", model: "gemini-3-pro", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'reviewer effort was (omitted) in the earlier run, not "high"',
  );
});

// Usefulness: without the stored refusal, the exact equality rule still refuses the same reviewer
// change, so existing callers keep the same behavior. Not redundant: the refusal cases above do not
// check the unchanged path.
test("restoreSessions still refuses a reviewer change without the refusal", () => {
  const next = roles({ reviewer: { kind: "claude", model: "sonnet", sessionId: null } });
  expect(() => restoreSessions(next, transcript(), CWD)).toThrow(
    "reviewer was agy in the earlier run, not claude",
  );
  const modelNext = roles({ reviewer: { kind: "agy", model: "gemini-3-flash", sessionId: null } });
  expect(() => restoreSessions(modelNext, transcript(), CWD)).toThrow(
    "reviewer model was (omitted) in the earlier run, not",
  );
});

// Usefulness: the exception is reviewer-only, so a worker or orchestrator change is still refused
// after a reviewer refusal. Not redundant: no other test covers the role boundary.
test("restoreSessions still refuses worker and orchestrator changes after a reviewer refusal", () => {
  const earlier = refusalTranscript();
  const worker = roles({ worker: { kind: "codex", model: "gpt-5", sessionId: null } });
  expect(() => restoreSessions(worker, earlier, CWD)).toThrow(
    "worker was claude in the earlier run, not codex",
  );
  const orchestrator = roles({
    orchestrator: { kind: "opencode", model: "p/m", sessionId: null },
  });
  expect(() => restoreSessions(orchestrator, earlier, CWD)).toThrow(
    "orchestrator was codex in the earlier run, not opencode",
  );
});

// Usefulness: the exception reads only the final attempt segment, so an earlier refusal followed by
// a final abort with no child turn still refuses the change. Not redundant: it covers the stale
// segment boundary.
test("restoreSessions refuses a change when a later attempt aborts with no reviewer turn", () => {
  const earlier = refusalTranscript();
  earlier.events.push(
    { type: "continued", exitCode: 130 },
    { type: "action", action: { action: "abort", reason: "another reason" } },
    { type: "gate" },
  );
  const next = roles({ reviewer: { kind: "claude", model: "sonnet", sessionId: null } });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    "reviewer was agy in the earlier run, not claude",
  );
});

// Usefulness: a changed reviewer starts a new session even when the refusal kept a confirmed id.
// Not redundant: the first case checks this with an unconfirmed id only.
test("restoreSessions clears a confirmed reviewer id after the refusal", () => {
  const earlier = refusalTranscript();
  earlier.roles.reviewer = { ...earlier.roles.reviewer, sessionId: "r-confirmed" };
  const next = roles({
    reviewer: { kind: "claude", model: "sonnet", sessionId: null },
  });
  restoreSessions(next, earlier, CWD);
  expect(next.reviewer.sessionId).toBeNull();
});

function sandboxTranscript(mode, kind = "codex") {
  const earlier = transcript();
  earlier.options = { reviewerSandbox: mode };
  earlier.roles.reviewer = { ...earlier.roles.reviewer, kind };
  earlier.exitCode = 1;
  earlier.events = [
    { type: "action", action: { action: "run_reviewer" } },
    {
      type: "result",
      role: "reviewer",
      result: { status: "error", refusal: "provider-safety" },
    },
    { type: "action", action: { action: "abort", reason: "provider safety" } },
    { type: "gate" },
  ];
  return earlier;
}

// Usefulness: a stored Codex containment refuses a continuation that switches to a non-Codex
// reviewer, and the usage error names the flag. Not redundant: no other test covers this switch.
test.each(["read-only", "workspace-write"])(
  "resolveReviewerSandbox refuses a %s continuation to a non-Codex reviewer",
  (mode) => {
    let failure;
    try {
      resolveReviewerSandbox({
        earlier: sandboxTranscript(mode),
        nextKind: "claude",
        requested: null,
        path: "run.json",
      });
    } catch (err) {
      failure = err;
    }
    expect(failure?.usage).toBe(true);
    expect(failure.message).toContain("--reviewer-sandbox");
  },
);

// Usefulness: a stored none mode is cleared when the continuation switches to a non-Codex
// reviewer, so no Codex flag reaches the new CLI. Not redundant: the refusal cases cover only a
// contained mode.
test("resolveReviewerSandbox clears a none mode for a non-Codex reviewer", () => {
  expect(
    resolveReviewerSandbox({
      earlier: sandboxTranscript("none"),
      nextKind: "claude",
      requested: null,
      path: "run.json",
    }),
  ).toBeNull();
});

// Usefulness: a Codex-to-Codex continuation keeps the recorded mode. Not redundant: the non-Codex
// cases do not cover the Codex target.
test("resolveReviewerSandbox keeps a Codex mode for a Codex reviewer", () => {
  expect(
    resolveReviewerSandbox({
      earlier: sandboxTranscript("read-only"),
      nextKind: "codex",
      requested: null,
      path: "run.json",
    }),
  ).toBe("read-only");
  expect(
    resolveReviewerSandbox({
      earlier: sandboxTranscript("none"),
      nextKind: "codex",
      requested: null,
      path: "run.json",
    }),
  ).toBe("none");
});

// Usefulness: a non-Codex earlier run stored no sandbox, so the legacy read-only default does not
// block a continuation to another non-Codex reviewer. Not redundant: no other test covers an
// absent field on a non-Codex earlier run.
test("resolveReviewerSandbox ignores the legacy mode of a non-Codex earlier run", () => {
  const earlier = transcript();
  earlier.roles.reviewer = { ...earlier.roles.reviewer, kind: "claude" };
  expect(
    resolveReviewerSandbox({
      earlier,
      nextKind: "agy",
      requested: null,
      path: "run.json",
    }),
  ).toBeNull();
});

// Usefulness: a bad transcript fails with a message that names the problem.
test("readContinuation rejects an unreadable or malformed transcript", async () => {
  await expect(readContinuation(join(tmpdir(), "no-such-agent-loop-run.json"))).rejects.toThrow(
    "--continue-from",
  );
  await expect(readJson("not json")).rejects.toThrow("not valid JSON");
  await expect(readJson({ cwd: CWD })).rejects.toThrow("has no roles");
  const bad = transcript();
  bad.roles.worker.sessionId = 7;
  await expect(readJson(bad)).rejects.toThrow("worker");
});

// Usefulness: a valid transcript is returned as written.
test("readContinuation returns the transcript", async () => {
  const value = transcript();
  expect(await readJson(value)).toEqual(value);
});

// One rule for every adapter: model and effort compare exactly, and an omitted
// value matches only an omitted value.
const ADAPTERS = ["claude", "codex", "agy", "opencode", "copilot", "muse"];

function pair(kind, before, now) {
  const earlier = transcript();
  earlier.roles.worker = { kind, sessionId: "w-1", ...before };
  return [roles({ worker: { kind, sessionId: null, ...now } }), earlier];
}

for (const kind of ADAPTERS) {
  // Usefulness: a changed effort refuses on every adapter, so the rule does not
  // depend on how an adapter passes effort (OpenCode joins it to the model).
  test(`restoreSessions rejects a changed effort for ${kind}`, () => {
    const [next, earlier] = pair(
      kind,
      { model: "m", effort: "high" },
      { model: "m", effort: "low" },
    );
    expect(() => restoreSessions(next, earlier, CWD)).toThrow(
      'worker effort was "high" in the earlier run, not "low"',
    );
    const [omitted, earlierSet] = pair(kind, { model: "m", effort: "high" }, { model: "m" });
    expect(() => restoreSessions(omitted, earlierSet, CWD)).toThrow("not (omitted)");
  });

  // Usefulness: an omitted model matches only an omitted model on every adapter.
  test(`restoreSessions treats an omitted model alike for ${kind}`, () => {
    const [same, earlierSame] = pair(kind, { model: null, effort: null }, { model: null });
    restoreSessions(same, earlierSame, CWD);
    expect(same.worker.sessionId).toBe("w-1");
    const [added, earlierNone] = pair(kind, { model: null }, { model: "m" });
    expect(() => restoreSessions(added, earlierNone, CWD)).toThrow(
      'worker model was (omitted) in the earlier run, not "m"',
    );
    const [dropped, earlierSet] = pair(kind, { model: "m" }, { model: null });
    expect(() => restoreSessions(dropped, earlierSet, CWD)).toThrow("not (omitted)");
  });
}

// Usefulness: the orchestrator is checked like every other role.
test("restoreSessions checks the orchestrator model and effort", () => {
  const earlier = transcript();
  earlier.roles.orchestrator = { kind: "opencode", model: "p/m", effort: "high", sessionId: "o-1" };
  const next = roles({ orchestrator: { kind: "opencode", model: "p/m", effort: null } });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'orchestrator effort was "high" in the earlier run, not (omitted)',
  );
});

// Usefulness: a transcript whose events are not a list is rejected, because the
// same-path continuation appends to them.
test("readContinuation rejects events that are not a list", async () => {
  await expect(readJson({ ...transcript(), events: "x" })).rejects.toThrow("events");
});

// Usefulness: an argument spread over the earlier events throws RangeError once
// the list passes the V8 argument limit, which is about 125,000 at the default
// stack and grows with a larger stack, so 2,000,000 events fail the old spread on
// any stack size in practice (#362 review). In memory, no disk I/O.
test("carryEarlierEvents copies more events than any argument spread can pass", () => {
  const count = 2_000_000;
  const event = { type: "e" };
  const earlier = {
    events: Array.from({ length: count }, () => event),
    exitCode: 2,
    error: "Step limit reached with work remaining.",
    options: { maxSteps: 1 },
  };
  const events = [{ type: "first" }];

  carryEarlierEvents(events, earlier);

  expect(events.length).toBe(count + 2);
  expect(events[0].type).toBe("first");
  expect(events[count]).toBe(event);
  expect(events[count + 1]).toMatchObject({
    type: "continued",
    earlier: { exitCode: 2, error: "Step limit reached with work remaining.", maxSteps: 1 },
  });
});

// Usefulness: a transcript with no events still gets the boundary event.
test("carryEarlierEvents adds only the boundary for a transcript with no events", () => {
  const events = [];
  carryEarlierEvents(events, {});
  expect(events).toHaveLength(1);
  expect(events[0].earlier).toEqual({ exitCode: null, error: null, maxSteps: null });
});

// Usefulness: acceptance (#490) — a read failure that is `null`, `undefined`, or has a throwing
// `message` getter still ends in the documented read error instead of a second error.
test.each([
  ["null", null],
  ["undefined", undefined],
  [
    "a throwing message getter",
    {
      get message() {
        throw new Error("getter");
      },
    },
  ],
])("readContinuation reports a read failure that throws %s", async (_name, thrown) => {
  readControl.active = true;
  readControl.value = thrown;
  try {
    await expect(readContinuation("run.json")).rejects.toThrow(
      "--continue-from cannot read run.json:",
    );
  } finally {
    readControl.active = false;
  }
});

// Usefulness: acceptance (#490) — an ordinary read failure keeps its message in the error text.
test("readContinuation keeps the message of an ordinary read failure", async () => {
  await expect(readContinuation("no-such-490-file.json")).rejects.toThrow(
    /cannot read no-such-490-file\.json: .*ENOENT/,
  );
});

// Usefulness: a role that never ran in the continued run still keeps the model recorded by the
// earlier run, so a later continuation stays checked.
test("restoreSessions carries the recorded resolvedModel to the new roles", () => {
  const earlier = transcript();
  earlier.roles.worker.resolvedModel = "claude-opus-5-5";
  const next = roles();
  restoreSessions(next, earlier, CWD);
  expect(next.worker.resolvedModel).toBe("claude-opus-5-5");
  expect(next.reviewer.resolvedModel).toBeUndefined();
});

// Usefulness: unresolved (null) is a recorded state of its own, so it carries over and a later
// continuation still sees that the latest turn named no model.
test("restoreSessions carries an unresolved resolvedModel as null", () => {
  const earlier = transcript();
  earlier.roles.worker.resolvedModel = null;
  earlier.roles.reviewer.resolvedModel = 7;
  const next = roles();
  restoreSessions(next, earlier, CWD);
  expect(next.worker.resolvedModel).toBeNull();
  expect(next.reviewer.resolvedModel).toBeUndefined();
});

// The injected probe stands in for the guarded turn that the CLI runs (`runProbeTurn`).
function probeWith(resolvedByRole) {
  return vi.fn(async (state, role) => {
    if (resolvedByRole[role] !== undefined) {
      state.resolvedModel = resolvedByRole[role];
      state.initModel = resolvedByRole[role];
    }
  });
}

// A probe that emulates Claude Code. Plan mode answers a requested haiku turn on sonnet while
// `init` names haiku. An old record holds the `init` model.
function claudeProbe(repo, modes) {
  return async (state, role) =>
    runProbeTurn({
      agents: {
        claude: {
          async run(probeState, _prompt, options) {
            modes.push(options.readOnly);
            probeState.initModel = "claude-haiku-5-5";
            probeState.resolvedModel = options.readOnly ? "claude-sonnet-5-5" : "claude-haiku-5-5";
            return "OK";
          },
        },
      },
      state,
      roleName: role,
      cwd: repo,
    });
}

// Usefulness: issue #1376. An old reviewer record holds the init model, and a plan-mode probe
// answers on another model, so the continuation must not refuse an unchanged configuration.
test("verifyResolvedModels accepts an old init-model record on a plan-mode probe", async () => {
  const repo = await createTempRepo();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    next.reviewer = {
      kind: "claude",
      model: "haiku",
      effort: null,
      sessionId: null,
      resolvedModel: "claude-haiku-5-5",
    };
    const modes = [];
    await expect(
      verifyResolvedModels(next, { probe: claudeProbe(repo, modes) }),
    ).resolves.toBeUndefined();
    expect(modes).toEqual([true]);
  } finally {
    warn.mockRestore();
    info.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: issue #1376. Only an absent source is a legacy record. A present value that is not
// a known source fails closed, so a Haiku-to-Sonnet difference is still refused.
test.each([
  ["null", null],
  ["a number", 7],
  ["an unknown string", "future-source"],
])("verifyResolvedModels refuses a changed model when the source is %s", async (_label, source) => {
  const earlier = transcript();
  earlier.roles.reviewer = {
    kind: "claude",
    model: "haiku",
    effort: null,
    sessionId: null,
    resolvedModel: "claude-haiku-5-5",
    resolvedModelSource: source,
  };
  const next = roles();
  next.reviewer = { kind: "claude", model: "haiku", effort: null, sessionId: null };
  restoreSessions(next, earlier, CWD);
  const probe = vi.fn(async (state) => {
    state.initModel = "claude-haiku-5-5";
    state.resolvedModel = "claude-sonnet-5-5";
  });
  await expect(verifyResolvedModels(next, { probe })).rejects.toThrow(
    'reviewer resolved to "claude-haiku-5-5" in the earlier run, not "claude-sonnet-5-5"',
  );
});

// Usefulness: issue #1376. A worker turn runs outside plan mode, so its record compares with the
// probe's init model.
test("verifyResolvedModels accepts an old init-model record on a worker probe", async () => {
  const repo = await createTempRepo();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    next.worker = {
      kind: "claude",
      model: "haiku",
      effort: null,
      sessionId: null,
      resolvedModel: "claude-haiku-5-5",
    };
    const modes = [];
    await expect(
      verifyResolvedModels(next, { probe: claudeProbe(repo, modes) }),
    ).resolves.toBeUndefined();
    expect(modes).toEqual([true]);
  } finally {
    warn.mockRestore();
    info.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: issue #1376. A worker probe without an init event still has a resolved modelUsage
// model. The comparison must use it and refuse a changed model for old and new records.
test.each([
  ["old", undefined],
  ["new", "init"],
])(
  "verifyResolvedModels refuses a changed worker model without a probe init (%s record)",
  async (_label, source) => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const next = roles();
      next.worker = {
        kind: "claude",
        model: "haiku",
        effort: null,
        sessionId: null,
        resolvedModel: "claude-haiku-5-5",
      };
      if (source !== undefined) next.worker.resolvedModelSource = source;
      const probe = vi.fn(async (state) => {
        state.resolvedModel = "claude-haiku-6-5";
      });
      await expect(verifyResolvedModels(next, { probe })).rejects.toThrow(
        'worker resolved to "claude-haiku-5-5" in the earlier run, not "claude-haiku-6-5"',
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  },
);

// Usefulness: issue #1376. A worker probe without an init event compares its resolved model, so an
// unchanged model passes.
test("verifyResolvedModels accepts an unchanged worker model without a probe init", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    next.worker = {
      kind: "claude",
      model: "haiku",
      effort: null,
      sessionId: null,
      resolvedModel: "claude-haiku-5-5",
    };
    const probe = vi.fn(async (state) => {
      state.resolvedModel = "claude-haiku-5-5";
    });
    await expect(verifyResolvedModels(next, { probe })).resolves.toBeUndefined();
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: issue #1376. A real default-model change is refused for a worker and a reviewer,
// for an old record and a new record. The probe value is like for like with the real turn.
test.each([
  [
    "worker old",
    "worker",
    undefined,
    "claude-haiku-5-5",
    "claude-haiku-6-5",
    "claude-sonnet-5-5",
    'worker resolved to "claude-haiku-5-5" in the earlier run, not "claude-haiku-6-5"',
  ],
  [
    "worker new",
    "worker",
    "init",
    "claude-haiku-5-5",
    "claude-haiku-6-5",
    "claude-sonnet-5-5",
    'worker resolved to "claude-haiku-5-5" in the earlier run, not "claude-haiku-6-5"',
  ],
  [
    "reviewer old",
    "reviewer",
    undefined,
    "claude-haiku-5-5",
    "claude-haiku-6-5",
    "claude-sonnet-5-5",
    'reviewer resolved to "claude-haiku-5-5" in the earlier run, not "claude-sonnet-5-5"',
  ],
  [
    "reviewer new",
    "reviewer",
    "modelUsage",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5-5",
    'reviewer resolved to "claude-sonnet-5-5" in the earlier run, not "claude-opus-5-5"',
  ],
])(
  "verifyResolvedModels refuses a changed %s record",
  async (_label, role, source, recorded, initModel, resolvedModel, message) => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const next = roles();
      next[role] = {
        kind: "claude",
        model: "haiku",
        effort: null,
        sessionId: null,
        resolvedModel: recorded,
      };
      if (source !== undefined) next[role].resolvedModelSource = source;
      const probe = vi.fn(async (state) => {
        state.initModel = initModel;
        state.resolvedModel = resolvedModel;
      });
      await expect(verifyResolvedModels(next, { probe })).rejects.toThrow(message);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  },
);

// Usefulness: issue #1376. An unchanged new record passes with the probe value of its role, so the
// per-role comparison does not refuse a session that changed nothing.
test.each([
  ["worker", "init", "claude-haiku-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"],
  ["reviewer", "modelUsage", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"],
])(
  "verifyResolvedModels accepts an unchanged new %s record",
  async (role, source, recorded, initModel, resolvedModel) => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const next = roles();
      next[role] = {
        kind: "claude",
        model: "haiku",
        effort: null,
        sessionId: null,
        resolvedModel: recorded,
        resolvedModelSource: source,
      };
      const probe = vi.fn(async (state) => {
        state.initModel = initModel;
        state.resolvedModel = resolvedModel;
      });
      await expect(verifyResolvedModels(next, { probe })).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  },
);

// Usefulness: a CLI default that changed between the runs is refused before any turn, and the
// refusal names the role and both models. A new --model flag is refused by the flag rule, so the
// advice must not offer it.
test("verifyResolvedModels rejects a role whose resolved model changed", async () => {
  const next = roles();
  next.worker.resolvedModel = "claude-opus-5-5";
  const probe = probeWith({ worker: "claude-opus-5-6" });
  const failure = await verifyResolvedModels(next, { probe }).catch((err) => err);
  expect(failure.message).toContain(
    'worker resolved to "claude-opus-5-5" in the earlier run, not "claude-opus-5-6"',
  );
  expect(failure.message).not.toMatch(/explicit/i);
  expect(failure.message).toContain("without --continue-from");
  // The probe starts a new session, never the continued one, with the new run's model and effort.
  expect(probe.mock.calls[0][0]).toMatchObject({
    kind: "claude",
    model: "opus",
    effort: "high",
    sessionId: null,
  });
});

// Usefulness: an unchanged resolved model continues, and a role with no record costs no probe.
test("verifyResolvedModels accepts an unchanged model and skips a role with no record", async () => {
  const next = roles();
  next.worker.resolvedModel = "claude-opus-5-5";
  const probe = probeWith({ worker: "claude-opus-5-5" });
  await verifyResolvedModels(next, { probe });
  expect(probe).toHaveBeenCalledTimes(1);
});

// Usefulness: a CLI that reports no model on the probe cannot be compared, so the run continues
// instead of refusing on a value that cannot be read.
test("verifyResolvedModels continues when the probe reports no model", async () => {
  const next = roles();
  next.worker.resolvedModel = "claude-opus-5-5";
  await expect(verifyResolvedModels(next, { probe: probeWith({}) })).resolves.toBeUndefined();
});

// Usefulness: a probe that fails refuses the continuation, because the model is unverified. A
// fatal guard error (a mutation, a cancel) keeps its own type so the caller can tell it apart.
test("verifyResolvedModels refuses when the probe fails and keeps a fatal error whole", async () => {
  const next = roles();
  next.worker.resolvedModel = "claude-opus-5-5";
  await expect(
    verifyResolvedModels(next, { probe: vi.fn().mockRejectedValue(new Error("boom")) }),
  ).rejects.toThrow("worker model probe failed: boom");
  const fatal = Object.assign(new Error("mutated"), { name: "MutationError" });
  await expect(
    verifyResolvedModels(next, { probe: vi.fn().mockRejectedValue(fatal) }),
  ).rejects.toBe(fatal);
});

// Usefulness: a record with no resolved model leaves the role unchecked, so the operator is told
// that the check did not run, and told apart from a CLI that cannot report a model.
test("verifyResolvedModels warns for a role with no recorded resolved model", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    await verifyResolvedModels(next, { probe: probeWith({}) });
    const warned = warn.mock.calls.flat().join("\n");
    expect(warned).toMatch(
      /did not run for worker \(claude\), because the earlier record has no resolved model/,
    );
    expect(warned).not.toMatch(/orchestrator|reviewer/);
    expect(info.mock.calls.flat().join("\n")).toMatch(/orchestrator .*reports no resolved model/);
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: when the latest recorded turn named no single model, no comparison is possible. The run
// must not probe, must not refuse, and must not compare against an older model, and it tells the
// operator that the check did not run.
test("verifyResolvedModels skips and warns when the latest recorded turn is unresolved", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    next.worker.resolvedModel = null;
    const probe = probeWith({ worker: "claude-opus-5-6" });
    await expect(verifyResolvedModels(next, { probe })).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join("\n")).toMatch(
      /did not run for worker \(claude\), because the latest turn of the earlier run did not name one model/,
    );
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: a probe that does not name one model (unresolved, or no field) cannot be compared, so
// it skips the comparison with the warning, never refuses and never passes silently.
test.each([
  ["unresolved", null],
  ["not reported", undefined],
])("verifyResolvedModels warns and skips when the probe is %s", async (_label, value) => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const next = roles();
    next.worker.resolvedModel = "claude-opus-5-5";
    const probe = vi.fn(async (state) => {
      if (value !== undefined) state.resolvedModel = value;
    });
    await expect(verifyResolvedModels(next, { probe })).resolves.toBeUndefined();
    expect(warn.mock.calls.flat().join("\n")).toMatch(
      /did not run for worker \(claude\), because the probe did not name one model/,
    );
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: verifies a transcript from before the option reads as markdown, and an invalid value
// is refused (ADR 0190, decision 5).
test("earlierReportFormat defaults to markdown and refuses an invalid value", () => {
  expect(() => earlierReportFormat({ options: {} }, "run.json")).toThrow(/markdown/);
  expect(() => earlierReportFormat({ options: null }, "run.json")).toThrow(/markdown/);
  expect(() => earlierReportFormat({ options: { reportFormat: "markdown" } }, "run.json")).toThrow(
    /markdown/,
  );
  expect(earlierReportFormat({ options: { reportFormat: "json" } }, "run.json")).toBe("json");
  expect(() => earlierReportFormat({ options: { reportFormat: "yaml" } }, "run.json")).toThrow(
    'has an invalid reportFormat option: "yaml"',
  );
});

// Usefulness: verifies a legacy transcript accepts an explicit markdown choice and a different
// value keeps the continue-from refusal (ADR 0190, decision 5).
test("resolveReportFormat allows an explicit json and refuses a different value", () => {
  expect(resolveReportFormat("json", "json")).toBe("json");
  expect(resolveReportFormat("json", null)).toBe("json");
  expect(() => resolveReportFormat("json", "markdown")).toThrow(
    "cannot be changed by --continue-from",
  );
});

// Usefulness: verifies the prompt-byte sum and last report restore with their session id.
test("restoreSessions copies sessionPromptBytes and lastReport for a restored session", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.sessionPromptBytes = 1234;
  earlier.roles.worker.lastReport = {
    conclusion: "done",
    blockers: "none",
    deferred: "later",
  };
  earlier.roles.reviewer.sessionPromptBytes = 10;
  restoreSessions(next, earlier, CWD);
  expect(next.worker.sessionPromptBytes).toBe(1234);
  expect(next.worker.lastReport).toEqual({
    conclusion: "done",
    blockers: "none",
    deferred: "later",
  });
  expect(next.reviewer.sessionPromptBytes).toBeUndefined();
});

// Usefulness: verifies a malformed prompt-byte sum is refused at the continuation boundary.
test("readContinuation rejects a malformed sessionPromptBytes value", async () => {
  const bad = transcript();
  bad.roles.worker.sessionPromptBytes = -1;
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: verifies the session prompt-byte option survives a continuation and rejects a change.
test("the session prompt-byte option survives a continuation", () => {
  const earlier = transcript({ options: { sessionPromptBytes: 4096 } });
  const held = earlierSessionPromptBytes(earlier, "run.json");
  expect(held).toBe(4096);
  expect(resolveSessionPromptBytes(held, null)).toBe(4096);
  expect(resolveSessionPromptBytes(held, 4096)).toBe(4096);
  expect(() => resolveSessionPromptBytes(held, 8192)).toThrow(
    "--session-prompt-bytes cannot be changed by --continue-from (the earlier run held: 4096).",
  );
  expect(earlierSessionPromptBytes(transcript(), "run.json")).toBeNull();
});

// Usefulness: verifies the recorded mode survives a continuation and a changed flag is refused
// naming both modes, so a continued run cannot silently change its loop policy.
test("the recorded mode survives a continuation and rejects a change", () => {
  const held = earlierMode(transcript({ options: { mode: "review-only" } }), "run.json");
  expect(held).toBe("review-only");
  expect(resolveMode(held, null)).toBe("review-only");
  expect(resolveMode(held, "review-only")).toBe("review-only");
  expect(() => resolveMode(held, "work-first")).toThrow(
    "--mode work-first cannot be changed by --continue-from (the earlier run held: review-only).",
  );
});

// Usefulness: verifies a transcript that recorded no mode continues with no mode, and any mode
// flag on it is refused with the earlier mode shown as none.
test("a transcript with no recorded mode takes no mode flag", () => {
  expect(earlierMode(transcript(), "run.json")).toBeNull();
  expect(earlierMode(transcript({ options: { mode: null } }), "run.json")).toBeNull();
  expect(resolveMode(null, null)).toBeNull();
  expect(() => resolveMode(null, "work-first")).toThrow(
    "--mode work-first cannot be changed by --continue-from (the earlier run held: none).",
  );
});

// Usefulness: verifies an invalid recorded mode is refused at the continuation boundary, so a
// damaged transcript never starts a run under an unknown loop policy.
test("an invalid recorded mode is refused", () => {
  for (const mode of ["bogus", 42, true]) {
    expect(() => earlierMode(transcript({ options: { mode } }), "run.json")).toThrow(
      "--continue-from run.json has an invalid mode option: " + JSON.stringify(mode) + ".",
    );
  }
});

// Usefulness: verifies an older transcript restores the latest child report from its events.
test("latestChildReportFromTranscript selects the latest report from older events", () => {
  const earlier = transcript({
    events: [
      {
        type: "result",
        role: "reviewer",
        at: "2026-01-01T00:00:01.000Z",
        result: { status: "ok", report: { conclusion: "reviewer earlier" } },
      },
      {
        type: "result",
        role: "worker",
        at: "2026-01-01T00:00:02.000Z",
        result: { status: "ok", report: { conclusion: "worker later" } },
      },
    ],
  });
  expect(latestChildReportFromTranscript(earlier).conclusion).toBe("worker later");
});

// Usefulness: verifies a different-transcript continuation carries both reports with their times.
test("restoreSessions carries event reports for a later continuation", () => {
  const next = roles();
  const earlier = transcript({
    events: [
      {
        type: "result",
        role: "reviewer",
        at: "2026-01-01T00:00:01.000Z",
        result: { status: "ok", report: { conclusion: "reviewer earlier" } },
      },
      {
        type: "result",
        role: "worker",
        at: "2026-01-01T00:00:02.000Z",
        result: { status: "ok", report: { conclusion: "worker later" } },
      },
    ],
  });
  restoreSessions(next, earlier, CWD);
  expect(next.worker.lastReport.conclusion).toBe("worker later");
  expect(next.worker.lastReportAt).toBe("2026-01-01T00:00:02.000Z");
  expect(next.reviewer.lastReport.conclusion).toBe("reviewer earlier");
  expect(next.reviewer.lastReportAt).toBe("2026-01-01T00:00:01.000Z");
  expect(latestChildReportFromTranscript({ roles: next, events: [] }).conclusion).toBe(
    "worker later",
  );
});

// Usefulness: verifies event order breaks a timestamp tie for a later continuation.
test("restoreSessions breaks a report timestamp tie by event order", () => {
  const next = roles();
  const at = "2026-01-01T00:00:01.000Z";
  const earlier = transcript({
    events: [
      {
        type: "result",
        role: "reviewer",
        at,
        result: { status: "ok", report: { conclusion: "reviewer earlier" } },
      },
      {
        type: "result",
        role: "worker",
        at,
        result: { status: "ok", report: { conclusion: "worker later" } },
      },
    ],
  });
  restoreSessions(next, earlier, CWD);
  expect(next.reviewer.lastReportAt).toBe(at);
  expect(next.worker.lastReportAt).toBe(at);
  expect(next.worker.lastReportOrder).toBe(1);
  expect(latestChildReportFromTranscript({ roles: next, events: [] }).conclusion).toBe(
    "worker later",
  );
});

// Usefulness: verifies event order selects the latest report when the events hold no timestamps.
test("restoreSessions orders event reports without timestamps", () => {
  const next = roles();
  const earlier = transcript({
    events: [
      {
        type: "result",
        role: "reviewer",
        result: { status: "ok", report: { conclusion: "reviewer earlier" } },
      },
      {
        type: "result",
        role: "worker",
        result: { status: "ok", report: { conclusion: "worker later" } },
      },
    ],
  });
  restoreSessions(next, earlier, CWD);
  expect(next.reviewer.lastReportOrder).toBe(0);
  expect(next.worker.lastReportOrder).toBe(1);
  expect(latestChildReportFromTranscript({ roles: next, events: [] }).conclusion).toBe(
    "worker later",
  );
});

function workerRefusalTranscript() {
  const earlier = transcript();
  earlier.exitCode = 1;
  earlier.roles.worker = {
    kind: "opencode",
    model: "p/m1",
    effort: "high",
    sessionId: "w-1",
    sessionUnconfirmed: true,
    conversationReplaced: true,
    taskSentTo: "w-1",
    resolvedModel: "p/m1",
    bodyEditRulesPending: true,
  };
  earlier.events = [
    { type: "action", action: { action: "run_worker" } },
    {
      type: "result",
      role: "worker",
      result: { status: "ok", report: { conclusion: "ok" } },
    },
    { type: "action", action: { action: "run_worker" } },
    {
      type: "result",
      role: "worker",
      result: { status: "error", refusedModel: "p/m1" },
    },
    { type: "action", action: { action: "abort", reason: "model refused" } },
    { type: "gate" },
  ];
  return earlier;
}

/** The same final worker abort, marked transient no-route instead of a refused model. */
function workerNoRouteTranscript() {
  const earlier = workerRefusalTranscript();
  earlier.events = earlier.events.map((event) =>
    event.type === "result" && event.role === "worker" && event.result?.refusedModel
      ? { ...event, result: { status: "error", transient: "no-route" } }
      : event,
  );
  return earlier;
}

// Usefulness: verifies acceptance of issue #2402 — a continued run may change the worker model
// after the final aborted attempt ended on a worker turn with refusedModel, and starts a new
// worker session on the same transcript.
test("restoreSessions allows a worker model change after a refused worker model", () => {
  const earlier = workerRefusalTranscript();
  const next = roles({
    worker: {
      kind: "opencode",
      model: "p/m2",
      effort: "high",
      sessionId: null,
    },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({ model: "p/m2", effort: "high", sessionId: null });
  expect(next.worker.sessionUnconfirmed).toBeUndefined();
  expect(next.worker.conversationReplaced).toBeUndefined();
  expect(next.worker.taskSentTo).toBeUndefined();
  expect(next.worker.resolvedModel).toBeUndefined();
  expect(next.worker.bodyEditRulesPending).toBeUndefined();
  expect(changes.modelChanges).toEqual([
    { role: "worker", from: "p/m1", to: "p/m2", at: expect.any(String) },
  ]);
  expect(changes.cliChanges).toBeUndefined();
  expect(next.orchestrator.sessionId).toBe("o-1");
  expect(next.reviewer.sessionId).toBeNull();
});

// Usefulness: verifies a continued run may change the worker model after the final aborted
// attempt ended on a no-route worker turn, and starts a new worker session on the same transcript.
test("restoreSessions allows a worker model change after a no-route worker turn", () => {
  const earlier = workerNoRouteTranscript();
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({ model: "p/m2", effort: "high", sessionId: null });
  expect(changes.modelChanges).toEqual([
    { role: "worker", from: "p/m1", to: "p/m2", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a malformed rate-limit result does not open the continuation exception.
// Not redundant: valid and missing-field cases are separate behavior checks.
test.each([
  ["missing quotaExhausted", { status: "error", quotaResetAt: "2099-01-01T00:00:00.000Z" }],
  ["invalid date", { status: "error", quotaExhausted: true, quotaResetAt: "not-a-time" }],
  [
    "invalid calendar date",
    { status: "error", quotaExhausted: true, quotaResetAt: "2026-02-30T00:00:00.000Z" },
  ],
  ["missing reset time", { status: "error", quotaExhausted: true }],
  ["non-string reset time", { status: "error", quotaExhausted: true, quotaResetAt: 2099 }],
])("restoreSessions refuses a worker model change after %s", (_name, result) => {
  const earlier = workerNoRouteTranscript();
  earlier.events = earlier.events.map((event) =>
    event.type === "result" && event.role === "worker" && event.result?.transient
      ? { ...event, result }
      : event,
  );
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'worker model was "p/m1" in the earlier run, not "p/m2"',
  );
});

// Usefulness: the shared rate-limit reader accepts only quotaExhausted and a valid ISO time.
// Not redundant: both transcript readers must use the same validation rule.
test("workerRateLimitedResetAtFromData requires quotaExhausted and a valid ISO time", () => {
  const data = (result) => ({
    exitCode: 1,
    events: [
      {
        type: "result",
        role: "worker",
        result,
      },
      { type: "action", action: { action: "abort", reason: "rate limit" } },
    ],
  });
  expect(
    workerRateLimitedResetAtFromData(
      data({ status: "error", quotaExhausted: true, quotaResetAt: "2099-01-01T00:00:00.000Z" }),
    ),
  ).toBe("2099-01-01T00:00:00.000Z");
  expect(
    workerRateLimitedResetAtFromData(
      data({ status: "error", quotaResetAt: "2099-01-01T00:00:00.000Z" }),
    ),
  ).toBeNull();
  expect(
    workerRateLimitedResetAtFromData(
      data({ status: "error", quotaExhausted: true, quotaResetAt: "2099-01-01" }),
    ),
  ).toBeNull();
});

// Usefulness: verifies a rate-limited worker turn opens the same worker model continuation change.
// Not redundant: refusedModel and no-route have separate cases, and quotaResetAt is new.
test("restoreSessions allows a worker model change after a rate-limited worker turn", () => {
  const earlier = workerNoRouteTranscript();
  earlier.events = earlier.events.map((event) =>
    event.type === "result" && event.role === "worker" && event.result?.transient
      ? {
          ...event,
          result: {
            status: "error",
            quotaExhausted: true,
            quotaResetAt: "2099-01-01T00:00:00.000Z",
          },
        }
      : event,
  );
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({ model: "p/m2", effort: "high", sessionId: null });
  expect(changes.modelChanges).toEqual([
    { role: "worker", from: "p/m1", to: "p/m2", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a capacity or connection failure does not open the continuation worker
// exception, so only no-route counts as a possible lost model.
test("restoreSessions refuses a worker model change after a capacity or connection turn", () => {
  for (const transient of ["capacity", "connection"]) {
    const earlier = workerNoRouteTranscript();
    earlier.events = earlier.events.map((event) =>
      event.type === "result" && event.role === "worker" && event.result?.transient
        ? { ...event, result: { status: "error", transient } }
        : event,
    );
    const next = roles({
      worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
    });
    expect(() => restoreSessions(next, earlier, CWD), transient).toThrow(
      'worker model was "p/m1" in the earlier run, not "p/m2"',
    );
  }
});

// Usefulness: a transcript whose worker switched to the fallback model after repeated timeouts
// continues on that fallback model, so the recorded roles.worker.model is the model to match.
test("restoreSessions continues on the fallback worker model recorded after a switch", () => {
  const earlier = transcript();
  earlier.roles.worker = {
    kind: "opencode",
    model: "p/fallback",
    effort: "high",
    sessionId: "w-new",
    resolvedModel: null,
  };
  const next = roles({
    worker: { kind: "opencode", model: "p/fallback", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({
    kind: "opencode",
    model: "p/fallback",
    effort: "high",
    sessionId: "w-new",
  });
  expect(changes).toBeNull();

  const primary = roles({
    worker: { kind: "opencode", model: "p/primary", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(primary, earlier, CWD)).toThrow(
    'worker model was "p/fallback" in the earlier run, not "p/primary"',
  );
});

// Usefulness: verifies a later worker turn without the no-route class closes the continuation
// exception, so only the latest worker turn decides.
test("restoreSessions refuses a worker model change after a later turn has no no-route class", () => {
  const earlier = workerNoRouteTranscript();
  earlier.events.push({ type: "result", role: "worker", result: { status: "error" } });
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'worker model was "p/m1" in the earlier run, not "p/m2"',
  );
});

// Usefulness: verifies the worker exception covers only a model change, so a worker CLI or effort
// change stays refused even after the refused worker model.
test("restoreSessions refuses other worker changes after a refused worker model", () => {
  const earlier = workerRefusalTranscript();
  const changedKind = roles({
    worker: { kind: "codex", model: "gpt-5", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(changedKind, earlier, CWD)).toThrow("worker was opencode");
  const effortOnly = roles({
    worker: { kind: "opencode", model: "p/m1", effort: "low", sessionId: null },
  });
  expect(() => restoreSessions(effortOnly, earlier, CWD)).toThrow("worker effort was");
  const modelAndEffort = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "low", sessionId: null },
  });
  expect(() => restoreSessions(modelAndEffort, earlier, CWD)).toThrow("worker");
});

// Usefulness: verifies the manual continuation condition uses the latest worker turn across the
// transcript, so a later non-worker continuation abort does not close the exception.
test("restoreSessions allows a worker model change after a later non-worker abort", () => {
  const earlier = workerRefusalTranscript();
  earlier.events.push(
    { type: "continued", exitCode: 130 },
    { type: "action", action: { action: "abort", reason: "another reason" } },
    { type: "gate" },
  );
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({ model: "p/m2", sessionId: null });
  expect(changes.modelChanges).toEqual([
    { role: "worker", from: "p/m1", to: "p/m2", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a later worker turn without refusedModel closes the manual continuation
// exception, so only the latest worker turn decides.
test("restoreSessions refuses a worker model change after a later worker turn has no refusedModel", () => {
  const earlier = workerRefusalTranscript();
  earlier.events.push({ type: "result", role: "worker", result: { status: "error" } });
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'worker model was "p/m1" in the earlier run, not "p/m2"',
  );
});

// Usefulness: verifies a manual continuation accepts a changed worker model when the latest
// worker turn failed with refusedModel even if the run was canceled without an orchestrator abort.
test("restoreSessions allows a worker model change after a canceled run with a refused worker turn", () => {
  const earlier = workerRefusalTranscript();
  earlier.exitCode = 130;
  earlier.events = earlier.events.filter(
    (event) => !(event.type === "action" && event.action?.action === "abort"),
  );
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(next.worker).toMatchObject({ model: "p/m2", sessionId: null });
  expect(changes.modelChanges).toEqual([
    { role: "worker", from: "p/m1", to: "p/m2", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a later worker invocation that has no result closes the manual
// continuation exception, so a canceled worker turn after a refusal refuses the model change.
test("restoreSessions refuses a worker model change after a canceled worker turn follows a refusal", () => {
  const earlier = workerRefusalTranscript();
  earlier.exitCode = 130;
  earlier.events = earlier.events.filter(
    (event) => !(event.type === "action" && event.action?.action === "abort"),
  );
  const gate = earlier.events.pop();
  earlier.events.push({ type: "invocation", role: "worker", status: "error" }, gate);
  const next = roles({
    worker: { kind: "opencode", model: "p/m2", effort: "high", sessionId: null },
  });
  expect(() => restoreSessions(next, earlier, CWD)).toThrow(
    'worker model was "p/m1" in the earlier run, not "p/m2"',
  );
});

// Usefulness: a transcript saved at a timeout switch keeps the pending timeout note mark for the
// continued worker session even when that session has no id yet.
test("restoreSessions carries the pending timeout worker note mark without a session", () => {
  const earlier = transcript();
  earlier.roles.worker = {
    kind: "claude",
    model: "fallback",
    effort: "high",
    sessionId: null,
    timeoutWorkerNotePending: true,
    sessionPromptBytes: 0,
  };
  const next = roles({
    worker: { kind: "claude", model: "fallback", effort: "high", sessionId: null },
  });
  const changes = restoreSessions(next, earlier, CWD);
  expect(changes).toBeNull();
  expect(next.worker).toMatchObject({
    kind: "claude",
    model: "fallback",
    effort: "high",
    sessionId: null,
    timeoutWorkerNotePending: true,
  });
});

// Usefulness: a malformed timeout worker note mark is refused, so a crafted transcript cannot
// reach the worker note route with another type.
test("readContinuation rejects a malformed timeout worker note mark", async () => {
  const bad = transcript();
  bad.roles.worker.timeoutWorkerNotePending = "yes";
  await expect(readJson(bad)).rejects.toThrow("invalid worker role");
});

// Usefulness: verifies the worker report comes from worker events, then the role record, never a reviewer.
test("latestWorkerReportFromTranscript reads the worker event, then the worker role record", () => {
  const result = (role, conclusion) => ({
    type: "result",
    role,
    result: { status: "ok", report: { conclusion } },
  });
  const record = transcript();
  record.roles.worker.lastReport = { conclusion: "role record" };
  record.roles.reviewer.lastReport = { conclusion: "reviewer record" };
  const events = [result("worker", "worker event"), result("reviewer", "reviewer later")];
  expect(latestWorkerReportFromTranscript({ ...record, events }).conclusion).toBe("worker event");
  expect(latestWorkerReportFromTranscript(record).conclusion).toBe("role record");
  expect(latestWorkerReportFromTranscript(transcript())).toBeNull();
});

// Usefulness: verifies a continuation restores the orchestrator mark alone, so no stale state marks it again.
test("restoreSessions marks the orchestrator from conversationReplaced only", () => {
  const marked = roles();
  const earlier = transcript();
  earlier.roles.orchestrator.conversationReplaced = true;
  restoreSessions(marked, earlier, CWD);
  expect(marked.orchestrator.conversationReplaced).toBe(true);
  expect(marked.orchestrator.pendingFullRules).toBeUndefined();

  const stale = roles();
  const old = transcript();
  old.roles.orchestrator.pendingFullRules = true;
  restoreSessions(stale, old, CWD);
  expect(stale.orchestrator.conversationReplaced).toBeUndefined();
});

// Usefulness: verifies the latest of a worker result and a carried event wins over the role record.
test("latestWorkerReportFromTranscript takes the later of a result event and a carried event", () => {
  const result = {
    type: "result",
    role: "worker",
    result: { status: "ok", report: { conclusion: "result event" } },
  };
  const carried = { type: "worker-report", report: { conclusion: "carried event" } };
  const record = transcript();
  record.roles.worker.lastReport = { conclusion: "role record" };
  const read = (events) => latestWorkerReportFromTranscript({ ...record, events }).conclusion;
  expect(read([result, carried])).toBe("carried event");
  expect(read([carried, result])).toBe("result event");
  expect(latestChildReportFromTranscript({ ...record, events: [result, carried] }).conclusion).toBe(
    "result event",
  );
});

// Usefulness: verifies each source drops a report that the checkpoint restore would drop.
test.each(["conclusion", "blockers", "deferred"])(
  "latestWorkerReportFromTranscript skips a report with an invalid %s",
  (field) => {
    const bad = { [field]: 7 };
    const good = { type: "worker-report", report: { [field]: null, conclusion: "valid" } };
    const sources = [
      { type: "result", role: "worker", result: { status: "ok", report: bad } },
      { type: "worker-report", report: bad },
    ];
    for (const source of sources) {
      const events = [good, source];
      expect(latestWorkerReportFromTranscript(transcript({ events })).conclusion).toBe("valid");
      expect(latestWorkerReportFromTranscript(transcript({ events: [source] }))).toBeNull();
    }
    const record = transcript();
    record.roles.worker.lastReport = bad;
    expect(latestWorkerReportFromTranscript(record)).toBeNull();
  },
);
// Usefulness: the orchestrator compaction mark restores with its session id, so the continued run refreshes its instructions.
test("restoreSessions keeps the orchestrator compaction mark with its session id", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.orchestrator.compactedInstructionsPending = true;
  restoreSessions(next, earlier, CWD);
  expect(next.orchestrator.compactedInstructionsPending).toBe(true);

  const noId = roles();
  const earlierNoId = transcript();
  earlierNoId.roles.orchestrator.sessionId = null;
  earlierNoId.roles.orchestrator.compactedInstructionsPending = true;
  restoreSessions(noId, earlierNoId, CWD);
  expect(noId.orchestrator.compactedInstructionsPending).toBeUndefined();
});

// Usefulness: the compaction mark of a worker pending full rules restores the full rules on continuation.
test("restoreSessions keeps the worker pending rules after a compaction", () => {
  const next = roles();
  const earlier = transcript();
  earlier.roles.worker.pendingFullRules = true;
  earlier.roles.worker.taskSentTo = "w-1";
  delete earlier.roles.worker.taskSentTo;
  restoreSessions(next, earlier, CWD);
  expect(next.worker.pendingFullRules).toBe(true);
  expect(next.worker.conversationReplaced).toBeUndefined();
  expect(next.worker.taskSentTo).toBeUndefined();
});

// Usefulness: a continuation refuses a compaction mark that is not a boolean.
test("readContinuation rejects a compaction instructions mark that is not a boolean", async () => {
  const bad = transcript();
  bad.roles.orchestrator.compactedInstructionsPending = "yes";
  await expect(readJson(bad)).rejects.toThrow("invalid orchestrator role");
});

// Usefulness: a recorded null follow-up was answered or dropped, so an earlier null report does not
// start it again (issue #2720).
test("followUpsFromTranscript keeps a recorded null follow-up", () => {
  const nullReport = { type: "result", role: "worker", result: { status: "ok", report: null } };
  const transcript = {
    task: "Task",
    roles: { worker: { sessionId: "w-1", followUp: null } },
    events: [nullReport],
  };
  expect(followUpsFromTranscript(transcript)).toEqual({ worker: null });
});

const resultEvent = (role, report) => ({
  type: "result",
  role,
  result: { status: "ok", report },
});
const actionEvent = (action) => ({ type: "action", action: { action } });

// Usefulness: verifies #2720: a transcript with no recorded follow-up follows the drop rule of the
// runtime. A turn of the other role or an accepted ending drops it, and a refused action does not.
test.each([
  ["a turn of the other role", [resultEvent("reviewer", {})], false],
  ["an accepted finish", [actionEvent("finish")], false],
  ["an abort", [actionEvent("abort")], false],
  ["a refused finish", [actionEvent("finish"), { type: "refusal" }], true],
  [
    "a retried abort and a refused dispatch",
    [actionEvent("abort"), actionEvent("run_worker")],
    true,
  ],
])("followUpsFromTranscript reads %s after a null report", (_name, later, kept) => {
  const transcript = {
    task: "Task",
    roles: { worker: { sessionId: "w-1" } },
    events: [resultEvent("worker", null), ...later],
  };

  expect(followUpsFromTranscript(transcript)).toEqual(
    kept ? { worker: { task: sha256("Task"), sessionId: "w-1" } } : {},
  );
});
