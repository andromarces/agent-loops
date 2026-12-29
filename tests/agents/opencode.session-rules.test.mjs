import { beforeEach, expect, test, vi } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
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

beforeEach(() => {
  vi.mocked(exec).mockReset();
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

// Usefulness: verifies every runtime entry that denies actions refuses a resume, and names each
// denied action that a stored rule allows. The config name `bash` reads as `shell` (issue #2818).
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

  const { state, result } = resume(options);
  const error = await result.catch((err) => err);

  expect(error.message).toBe(
    `opencode did not resume session ${ID}: its stored permission rules allow ${denied.join(", ")}, which this turn denies. Start a new run to use a session without them.`,
  );
  expect(error.sessionMissing).toBeUndefined();
  expect(state.sessionId).toBe(ID);
  expect(vi.mocked(exec).mock.calls.map(([, args]) => args)).toEqual([READ_ARGS]);
});

// Usefulness: verifies which stored rules count as an allow of a denied action. OpenCode takes a
// wildcard action, any resource, and `ask`. Only a later deny of every resource cancels an allow.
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

// Usefulness: verifies a session without a rule that allows a denied action resumes as before. A
// missing session has no rule. Not redundant: the cases above cover refusals only.
test.each([
  ["no stored rule", () => Promise.resolve(reply(undefined))],
  ["an allow of another action", () => Promise.resolve(reply([rule("webfetch"), rule("read")]))],
  [
    "a later deny of every resource",
    () => Promise.resolve(reply([rule("opencode_api"), rule("*", "deny")])),
  ],
  [
    "a missing session",
    () =>
      Promise.reject(
        failure({
          exitCode: 1,
          stdout: JSON.stringify({ _tag: "SessionNotFoundError", sessionID: ID }),
        }),
      ),
  ],
])("resumes on %s", async (_name, read) => {
  vi.mocked(exec).mockImplementationOnce(read).mockResolvedValueOnce(turn);

  await expect(resume({ readOnly: true }).result).resolves.toBe("opencode reply");
  expect(calledArgs().slice(0, 2)).toEqual(["api", "run"]);
});

// Usefulness: verifies an unread or unknown reply never passes as "no rule", and that the message
// carries no output of the read.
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

  expect(error).toMatchObject({ isCanceled: true, message: "opencode was canceled." });
  expect(calledArgs()).toEqual(["api"]);
});

// Usefulness: verifies the read takes the bounds of the turn and no runtime entry. An inherited
// plugin entry of an outer run stays removed, as on the session export.
test("reads the rules with the turn bounds", async () => {
  vi.mocked(exec).mockResolvedValueOnce(reply(undefined)).mockResolvedValueOnce(turn);
  const signal = new AbortController().signal;
  const env = {
    OPENCODE_CONFIG_CONTENT: '{"theme":"x","plugins":["/x/agent-loop-opencode-limit-Ab12cd"]}',
  };

  await resume({ readOnly: true, timeout: 30, signal, role: "reviewer", env }).result;

  expect(exec).toHaveBeenNthCalledWith(1, "opencode", READ_ARGS, {
    cwd: "/dir",
    timeout: 30,
    signal,
    role: "reviewer",
    env: { OPENCODE_CONFIG_CONTENT: '{"theme":"x"}' },
  });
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
