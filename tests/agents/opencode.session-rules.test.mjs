import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { textEvent } from "./opencode-helpers.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

const ID = "sess-oc";
const READ_ARGS = ["api", "get", "--standalone", `/api/session/${ID}`];
const rule = (action, effect = "allow", resource = "*") => ({ action, resource, effect });
const reply = (permissions) => ({
  stdout: JSON.stringify({ data: { id: ID, ...(permissions !== undefined && { permissions }) } }),
  stderr: "",
});
const turn = { stdout: textEvent("opencode reply"), stderr: "" };
const failure = (fields) => Object.assign(new Error("read failed"), fields);

/** Runs one turn on a stored session and returns the state and the result promise. */
function resume(options) {
  const state = { kind: "opencode", sessionId: ID, model: null, effort: null };
  return { state, result: runOpenCode(state, "oc prompt", { cwd: "/dir", ...options }) };
}

const calledArgs = () => vi.mocked(exec).mock.calls.map(([, args]) => args[0]);
const callOptions = () => vi.mocked(exec).mock.calls.map(([, , options]) => options);

const tempDirs = [];
const PLATFORM = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  vi.mocked(exec).mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", PLATFORM);
  for (const dir of tempDirs.splice(0)) await removePath(dir);
});

const SESSIONS = ["opencode_session_create", "opencode_session_prompt"];
const AUTOMATIONS = ["automation_create", "automation_update", "automation_resume"];
const NO_SHELL = [
  "shell",
  ...SESSIONS,
  "opencode_worktree_create",
  ...AUTOMATIONS,
  "opencode_api",
  "subagent",
];
const BROWSER = ["webfetch", "websearch", "browser"];
const NO_BROWSER = [...BROWSER, ...SESSIONS, ...AUTOMATIONS, "opencode_api", "subagent"];
const NO_SHELL_NO_BROWSER = ["shell", ...BROWSER, ...NO_SHELL.slice(1)];

// Usefulness: verifies that each runtime entry with a deny refuses a resume, and names each denied
// action of ADR 0425 decision 2 (issue #2818).
test.each([
  [{ readOnly: true }, ["edit", "opencode_api", "subagent"]],
  [{ noShell: true }, NO_SHELL],
  [{ noBrowser: true }, NO_BROWSER],
  [{ noShell: true, noBrowser: true }, NO_SHELL_NO_BROWSER],
  [{ readOnly: true, noShell: true }, ["edit", ...NO_SHELL]],
  [{ readOnly: true, noBrowser: true }, ["edit", ...NO_BROWSER]],
  [{ readOnly: true, noShell: true, noBrowser: true }, ["edit", ...NO_SHELL_NO_BROWSER]],
])("refuses a resume whose stored rule allows a denied action: %o", async (options, denied) => {
  vi.mocked(exec)
    .mockResolvedValueOnce(reply([rule("*")]))
    .mockResolvedValue(turn);

  // A no-shell `build` turn writes its removal plugin before the read (ADR 0426).
  const env = { TMPDIR: await trackedTempDir("oc-stored-rule-", tempDirs) };
  const { state, result } = resume({ ...options, env });
  const error = await result.catch((err) => err);

  expect(error.message).toBe(
    `opencode did not resume session ${ID}: its stored permission rules allow ${denied.join(", ")}, which this turn denies. Start a new run to use a session without them.`,
  );
  expect(error.sessionMissing).toBeUndefined();
  expect(error.promptNotSent).toBe(true);
  expect(state.sessionId).toBe(ID);
  expect(vi.mocked(exec).mock.calls.map(([, args]) => args)).toEqual([READ_ARGS]);
});

// Usefulness: verifies stored rules that refuse a resume under ADR 0425 decision 2.
test.each([
  ["a wildcard action", [rule("opencode_*")]],
  ["one resource", [rule("opencode_api", "allow", "GET /api/session")]],
  ["an ask rule", [rule("opencode_api", "ask")]],
  ["a narrower later deny", [rule("opencode_api"), rule("opencode_api", "deny", "GET /api/x")]],
  ["a later allow", [rule("opencode_api", "deny"), rule("opencode_api")]],
])("refuses a resume on %s", async (_name, permissions) => {
  vi.mocked(exec).mockResolvedValueOnce(reply(permissions)).mockResolvedValue(turn);

  await expect(resume({ readOnly: true }).result).rejects.toThrow(
    "its stored permission rules allow opencode_api",
  );
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies reads that pass under ADR 0425 decisions 2 and 3. Not redundant: the cases
// above cover refusals only.
test.each([
  ["no stored rule", () => Promise.resolve(reply(undefined))],
  ["an allow of another action", () => Promise.resolve(reply([rule("webfetch"), rule("read")]))],
  [
    "a later deny of every resource",
    () => Promise.resolve(reply([rule("opencode_api"), rule("*", "deny")])),
  ],
])("resumes on %s", async (_name, read) => {
  vi.mocked(exec).mockImplementationOnce(read).mockResolvedValueOnce(turn);

  await expect(resume({ readOnly: true }).result).resolves.toBe("opencode reply");
  expect(calledArgs().slice(0, 2)).toEqual(["api", "run"]);
});

// Usefulness: verifies ADR 0430. A missing session on the rule read asks for the first-turn rerun and
// starts no model process. Not redundant: the other read cases either pass or refuse with no rerun.
test("marks a session missing on the rule read for the first-turn rerun", async () => {
  const stdout = JSON.stringify({ _tag: "SessionNotFoundError", sessionID: ID });
  vi.mocked(exec)
    .mockRejectedValueOnce(failure({ exitCode: 1, stdout }))
    .mockResolvedValue(turn);

  const error = await resume({ readOnly: true }).result.catch((err) => err);

  expect(error).toMatchObject({ sessionMissing: true, promptNotSent: true });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies reads that refuse under ADR 0425 decision 3, with no read output in the
// message and no first-turn rerun.
test.each([
  ["a failed read", failure({ exitCode: 1, stdout: "secret-output" }), "exit code 1"],
  [
    "a missing report for another session",
    failure({
      exitCode: 1,
      stdout: JSON.stringify({ _tag: "SessionNotFoundError", sessionID: "other" }),
    }),
    "exit code 1",
  ],
  ["a timeout", failure({ timedOut: true, stdout: "" }), "timeout"],
  ...[
    ["another exit code", { exitCode: 2 }, "exit code 2"],
    ["a timeout", { exitCode: 1, timedOut: true }, "timeout"],
    ["a cancel", { exitCode: 1, isCanceled: true }, "exit code 1"],
    ["a terminated read", { exitCode: 1, isTerminated: true }, "exit code 1"],
    ["a signal", { signal: "SIGKILL", isTerminated: true }, "exit code none"],
  ].map(([name, fields, reason]) => [
    `a missing report with ${name}`,
    failure({ ...fields, stdout: JSON.stringify({ _tag: "SessionNotFoundError", sessionID: ID }) }),
    reason,
  ]),
  ["text that is not JSON", { stdout: "secret-output" }, "unknown shape"],
  ["a reply without data", { stdout: "{}" }, "unknown shape"],
  ["a reply for another session", { stdout: '{"data":{"id":"other"}}' }, "unknown shape"],
  ["rules that are no list", reply({}), "unknown shape"],
  ["a null rule list", reply(null), "unknown shape"],
  ["a null rule", reply([null]), "unknown shape"],
  ["a rule without an action", reply([{ resource: "*", effect: "allow" }]), "unknown shape"],
  ["a rule without a resource", reply([{ action: "edit", effect: "allow" }]), "unknown shape"],
  ["an unknown effect", reply([rule("edit", "secret-output")]), "unknown shape"],
])("refuses a resume on %s", async (_name, read, reason) => {
  const mocked = vi.mocked(exec);
  if (read instanceof Error) mocked.mockRejectedValueOnce(read);
  else mocked.mockResolvedValueOnce(read);
  mocked.mockResolvedValue(turn);

  const error = await resume({ readOnly: true }).result.catch((err) => err);

  expect(error.message).toContain(`opencode did not resume session ${ID}`);
  expect(error.message).toContain(reason);
  expect(error.message).not.toContain("secret-output");
  expect(error.sessionMissing).toBeUndefined();
  expect(error.promptNotSent).toBe(true);
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies a cancel during the read ends the turn as canceled and starts no turn.
test("ends as canceled when the signal aborts during the read", async () => {
  const controller = new AbortController();
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(failure({ isCanceled: true }));
    })
    .mockResolvedValue(turn);

  const error = await resume({ readOnly: true, signal: controller.signal }).result.catch((e) => e);

  expect(error).toMatchObject({
    isCanceled: true,
    message: "opencode was canceled.",
    promptNotSent: true,
  });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies a cancel after a successful read and before the model process starts no turn.
test("ends as canceled when the signal aborts after the read", async () => {
  const controller = new AbortController();
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve(reply(undefined));
    })
    .mockResolvedValue(turn);

  const error = await resume({ readOnly: true, signal: controller.signal }).result.catch((e) => e);

  expect(error).toMatchObject({ isCanceled: true, promptNotSent: true });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies that the adapter sets no `promptNotSent` on this model process failure.
test("leaves a model process failure without the unsent mark", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(reply(undefined))
    .mockRejectedValueOnce(failure({ exitCode: 1, stdout: "", stderr: "" }));

  const error = await resume({ readOnly: true }).result.catch((err) => err);

  expect(calledArgs()).toEqual(["api", "run"]);
  expect(error.promptNotSent).toBeUndefined();
});

// Usefulness: verifies the read gets the launch options of the model process, such as environment,
// bounds, cleanup, and PID callback.
test("starts the read with the launch options of the model process", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(exec).mockResolvedValueOnce(reply(undefined)).mockResolvedValueOnce(turn);
  const signal = new AbortController().signal;
  const onTurnChild = () => {};
  const onTurnEndSurvivors = () => {};
  const tmp = await trackedTempDir("oc-read-launch-", tempDirs);
  const env = {
    TMPDIR: tmp,
    OPENCODE_DB: "/other.db",
    OPENCODE_CONFIG_CONTENT: '{"theme":"x","plugins":["/x/agent-loop-opencode-limit-Ab12cd"]}',
  };

  await resume({
    readOnly: true,
    timeout: 30,
    signal,
    role: "reviewer",
    env,
    contextLimit: { tokens: 1000 },
    onTurnChild,
    onTurnEndSurvivors,
  }).result;

  const [read, model] = callOptions();
  const { input, onStdoutData, ...launch } = model;
  expect(input).toBe("oc prompt");
  expect(onStdoutData).toEqual(expect.any(Function));
  expect(read).toStrictEqual(launch);
  expect(read).toMatchObject({
    cwd: "/dir",
    signal,
    role: "reviewer",
    turnEnd: true,
    windowsTurnEnd: true,
    onSpawn: onTurnChild,
    onTurnEndSurvivors,
    env: { PWD: "/dir", TMPDIR: tmp, OPENCODE_DB: "/other.db" },
  });
  const config = JSON.parse(read.env.OPENCODE_CONFIG_CONTENT);
  expect(config.agent.plan.permission.opencode_api).toBe("deny");
  expect(config.plugins).toEqual([expect.stringContaining(tmp)]);
});

// Usefulness: verifies ADR 0317 with a startup-file check: the model process gets its own compare
// after the read and after the count write.
test("counts the prompt and then runs a given startup file check before the model process", async () => {
  const order = [];
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      order.push("read");
      return Promise.resolve(reply(undefined));
    })
    .mockImplementationOnce(() => {
      order.push("model");
      return Promise.resolve(turn);
    });
  const checkStartupFiles = (roleName) => {
    order.push(`compare ${roleName}`);
    return Promise.resolve({ refused: false });
  };
  const onPromptStart = async () => order.push("count");

  await resume({ readOnly: true, role: "reviewer", checkStartupFiles, onPromptStart }).result;

  expect(order).toEqual(["read", "count", "compare reviewer", "model"]);
});

// Usefulness: verifies a compare that refuses or fails after the read starts no model process.
test.each([
  ["refuses", () => Promise.resolve({ refused: true, error: "files changed" }), "files changed"],
  ["fails", () => Promise.reject(new Error("unreadable")), "unreadable"],
])("starts no model process when the startup file compare %s", async (_name, compare, text) => {
  vi.mocked(exec).mockResolvedValueOnce(reply(undefined)).mockResolvedValue(turn);
  const onPromptStart = vi.fn();

  const options = { readOnly: true, checkStartupFiles: compare, onPromptStart };
  const error = await resume(options).result.catch((e) => e);

  expect(error).toMatchObject({ message: text, promptNotSent: true });
  expect(onPromptStart).toHaveBeenCalledOnce();
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies a cancel or a passed deadline during the compare marks the counted prompt as
// not sent, so the runtime withdraws it.
test.each([
  ["a cancel", (controller) => controller.abort(), { isCanceled: true }],
  ["a passed deadline", () => vi.setSystemTime(Date.now() + 30_000), { timedOut: true }],
])(
  "marks the prompt unsent after %s during the startup file compare",
  async (_name, during, marks) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const controller = new AbortController();
    vi.mocked(exec).mockResolvedValueOnce(reply(undefined)).mockResolvedValue(turn);
    const onPromptStart = vi.fn();
    const checkStartupFiles = async () => {
      during(controller);
      return { refused: false };
    };

    const options = { readOnly: true, timeout: 30, signal: controller.signal };
    const error = await resume({ ...options, checkStartupFiles, onPromptStart }).result.catch(
      (e) => e,
    );

    expect(error).toMatchObject({ ...marks, promptNotSent: true });
    expect(onPromptStart).toHaveBeenCalledOnce();
    expect(calledArgs()).toEqual(["api"]);
  },
);

// Usefulness: verifies the read, the model process, and the export share the deadline of a timed
// turn.
test("gives the model process and the export the time that the read left", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const after = (seconds, value) => () => {
    vi.setSystemTime(Date.now() + seconds * 1000);
    return Promise.resolve(value);
  };
  vi.mocked(exec)
    .mockImplementationOnce(after(10, reply(undefined)))
    .mockImplementationOnce(after(5, { stdout: textEvent("opencode reply", "msg1"), stderr: "" }))
    .mockResolvedValueOnce({ stdout: '{"messages":[]}', stderr: "" });

  await resume({ readOnly: true, timeout: 30 }).result;

  expect(calledArgs()).toEqual(["api", "run", "session"]);
  expect(callOptions().map((options) => options.timeout)).toEqual([30, 20, 15]);
});

// Usefulness: verifies a short deadline: the model process gets the exact time that the read left.
test.each([
  [1, 41, 0.959],
  [30, 29_500, 0.5],
])("gives the model process the rest of a %i s timeout after a %i ms read", async (...row) => {
  const [timeout, spent, rest] = row;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + spent);
      return Promise.resolve(reply(undefined));
    })
    .mockResolvedValue(turn);

  await resume({ readOnly: true, timeout }).result;

  expect(callOptions()[1].timeout).toBe(rest);
});

// Usefulness: verifies that the time of the count write and of the compare comes off the model
// timeout.
test("takes the count write and the startup file compare off the model timeout", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const spend = (ms) => vi.setSystemTime(Date.now() + ms);
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      spend(10_000);
      return Promise.resolve(reply(undefined));
    })
    .mockResolvedValue(turn);
  const onPromptStart = async () => spend(5_000);
  const checkStartupFiles = async () => {
    spend(2_000);
    return { refused: false };
  };

  await resume({ readOnly: true, timeout: 30, onPromptStart, checkStartupFiles }).result;

  expect(callOptions()[1].timeout).toBe(13);
});

// Usefulness: verifies a deadline that passes during the count write starts no model process.
test("refuses a model start when the count write passes the deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(exec).mockResolvedValueOnce(reply(undefined)).mockResolvedValue(turn);
  const onPromptStart = async () => vi.setSystemTime(Date.now() + 30_000);

  const error = await resume({ readOnly: true, timeout: 30, onPromptStart }).result.catch(
    (err) => err,
  );

  expect(error).toMatchObject({ timedOut: true, promptNotSent: true });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies a read that passes the deadline starts no model process and reads as a turn
// timeout.
test.each([31_000, 30_000])("refuses a model start after a %i ms read", async (spent) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const started = Date.now();
  vi.mocked(exec)
    .mockImplementationOnce(() => {
      vi.setSystemTime(started + spent);
      return Promise.resolve(reply(undefined));
    })
    .mockResolvedValue(turn);

  const error = await resume({ readOnly: true, timeout: 30 }).result.catch((err) => err);

  expect(error).toMatchObject({
    timedOut: true,
    promptNotSent: true,
    timeoutStartedAt: started,
    timeoutEndedAt: started + 30_000,
  });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies a timed-out read reaches the runtime as a timeout with its window.
test("keeps the timeout marks of a timed-out read", async () => {
  const marks = { timedOut: true, timeoutStartedAt: 1, timeoutEndedAt: 30_001 };
  vi.mocked(exec).mockRejectedValueOnce(failure(marks));

  const error = await resume({ readOnly: true, timeout: 30 }).result.catch((err) => err);

  expect(error).toMatchObject({ ...marks, promptNotSent: true });
});

// Usefulness: verifies the action match of ADR 0425 decision 2 on each platform.
test.each([
  ["win32", "an allow in capitals", [rule("OPENCODE_API")], false],
  ["linux", "an allow in capitals", [rule("OPENCODE_API")], false],
  ["win32", "a later deny in capitals", [rule("opencode_api"), rule("OPENCODE_API", "deny")], true],
  ["linux", "a later deny in capitals", [rule("opencode_api"), rule("OPENCODE_API", "deny")], true],
  ["win32", "a trailing space and star", [rule("opencode_api *")], true],
  ["linux", "a trailing space and star", [rule("opencode_api *")], true],
])("on %s, matches %s", async (platform, _name, permissions, refuses) => {
  Object.defineProperty(process, "platform", { ...PLATFORM, value: platform });
  vi.mocked(exec).mockResolvedValueOnce(reply(permissions)).mockResolvedValue(turn);

  const outcome = await resume({ readOnly: true }).result.catch((err) => err.message);

  if (refuses) expect(outcome).toContain("its stored permission rules allow opencode_api");
  else expect(outcome).toBe("opencode reply");
});

// Usefulness: verifies a turn without a deny entry, and a first turn, start no added process. An
// operator deny in the inherited config is not a deny of the runtime entry.
test.each([
  ["a turn without flags", ID, {}],
  ["an excerpt grant", ID, { excerptDir: "/excerpt" }],
  [
    "an operator deny",
    ID,
    {
      excerptDir: "/excerpt",
      env: {
        OPENCODE_CONFIG_CONTENT: '{"agent":{"build":{"permission":{"opencode_api":"deny"}}}}',
      },
    },
  ],
  ["a first turn", null, { readOnly: true }],
])("reads no rule on %s", async (_name, sessionId, options) => {
  vi.mocked(exec).mockResolvedValueOnce(turn);
  const state = { kind: "opencode", sessionId, model: null, effort: null };

  await runOpenCode(state, "oc prompt", { cwd: "/dir", ...options });

  expect(calledArgs()[0]).toBe("run");
});
