import { writeFile } from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { textEvent } from "./opencode-helpers.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  setVerbose: vi.fn(),
  setLogsToStderr: vi.fn(),
}));

// The catalog that the discovery process reports.
const model = (id, limit, enabled = true) => ({ providerID: "acme", id, limit, enabled });
const CATALOG = [
  model("big", { context: 1_000_000, output: 64_000 }),
  model("split", { context: 400_000, input: 272_000, output: 128_000 }),
  model("small", { context: 128_000, output: 8_000 }),
  model("capped", { context: 1_000_000, input: 90_000, output: 8_000 }),
  model("unknown", { context: 0, output: 0 }),
  model("off", { context: 1_000_000, output: 64_000 }, false),
  model("team/nested", { context: 500_000, output: 64_000 }),
];

let runOpenCode;
let exec;
let logWarn;
let catalog;
let turns;
let discoveries;

/** The config that one process received. */
const configOf = (options) => JSON.parse(options.env.OPENCODE_CONFIG_CONTENT);

beforeEach(async () => {
  // A new module instance per case, so each once-per-process warning starts unset.
  vi.resetModules();
  ({ runOpenCode } = await import("../../src/agents/opencode.mjs"));
  ({ exec } = await import("../../src/lib/exec.mjs"));
  ({ logWarn } = await import("../../src/lib/log.mjs"));
  vi.mocked(logWarn).mockClear();
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", undefined);
  catalog = CATALOG;
  turns = [];
  discoveries = [];
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockImplementation(async (_command, args, options) => {
    if (args[0] === "models") {
      discoveries.push({ args, options });
      const reporter = configOf(options).plugins.at(-1);
      await writeFile(reporter.options.out, JSON.stringify(catalog), "utf8");
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "session") return { stdout: "{}", stderr: "" };
    turns.push({ args, options });
    return { stdout: textEvent("ok", "m1"), stderr: "" };
  });
});

const LIMIT = { tokens: 200_000, named: false };

async function turn(state, options = {}) {
  const role = { kind: "opencode", sessionId: null, ...state };
  await runOpenCode(role, "prompt", { cwd: "/dir", contextLimit: LIMIT, ...options });
  return turns.at(-1).options;
}

const inputs = (options) =>
  Object.fromEntries(
    Object.entries(configOf(options).providers?.acme?.models ?? {}).map(([id, entry]) => [
      id,
      entry.limit,
    ]),
  );

// Usefulness: verifies a first and a resumed turn set only `limit.input` of the used model, after a
// standalone discovery process that lists the models of the same config.
test("opencode sets limit.input of the used model on first and resumed turns", async () => {
  for (const sessionId of [null, "sess-oc"]) {
    const options = await turn({ sessionId, model: "acme/big" });

    expect(inputs(options)).toEqual({ big: { input: 200_000 } });
    expect(discoveries.at(-1).args).toEqual(["models", "--standalone"]);
    expect(discoveries.at(-1).options.env.PWD).toBe("/dir");
    expect(configOf(options).plugins).toBeUndefined();
  }
  expect(discoveries).toHaveLength(2);
});

// Usefulness: verifies the limit resolves for a variant, an effort, a fallback model, and a model id
// with a slash, and never names another model.
test("opencode resolves the limit for the model the turn uses", async () => {
  expect(inputs(await turn({ model: "acme/split#high" }))).toEqual({ split: { input: 200_000 } });
  expect(inputs(await turn({ model: "acme/big", effort: "high" }))).toEqual({
    big: { input: 200_000 },
  });
  expect(inputs(await turn({ model: "acme/team/nested" }))).toEqual({
    "team/nested": { input: 200_000 },
  });
});

// Usefulness: verifies a window at or below the limit, from the context or the input limit, is
// never raised, and the turn then passes no config at all.
test("opencode never raises a smaller limit", async () => {
  for (const name of ["acme/small", "acme/capped"]) {
    const options = await turn({ model: name });

    expect(options.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  }
  expect(logWarn).not.toHaveBeenCalled();
});

// Usefulness: verifies a run with no model limits every enabled model above the limit, because
// OpenCode selects the model, and leaves a smaller window alone.
test("opencode limits every enabled model when the run names none", async () => {
  const options = await turn({});

  expect(Object.keys(inputs(options)).sort()).toEqual(["big", "split", "team/nested"]);
});

// Usefulness: verifies a model with no known window keeps its limit, one warning appears for
// repeated turns, and the turn still runs.
test("opencode warns once and changes nothing for a model with no known limit", async () => {
  for (const name of ["acme/unknown", "acme/unknown", "acme/missing"]) {
    const options = await turn({ model: name });

    expect(options.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  }
  expect(logWarn).toHaveBeenCalledTimes(1);
  expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("acme/unknown"));
});

// Usefulness: verifies a failed discovery never fails the turn: the turn runs with no limit setting
// and one warning appears.
test("opencode runs the turn with no setting when the discovery fails", async () => {
  catalog = null;
  for (let count = 0; count < 2; count += 1) {
    const options = await turn({ model: "acme/big" });

    expect(options.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  }
  expect(turns).toHaveLength(2);
  expect(logWarn).toHaveBeenCalledTimes(1);
});

// Usefulness: verifies a cancel during the discovery ends the turn as canceled and starts no turn.
test("opencode starts no turn after a cancel during the discovery", async () => {
  const controller = new AbortController();
  vi.mocked(exec).mockImplementation(async () => {
    controller.abort();
    throw Object.assign(new Error("canceled"), { isCanceled: true });
  });

  await expect(turn({ model: "acme/big" }, { signal: controller.signal })).rejects.toMatchObject({
    isCanceled: true,
  });
  expect(exec).toHaveBeenCalledTimes(1);
});

// Usefulness: verifies the limit joins the permission entry of the adapter on a read-only and a
// denial turn and on a resumed turn, and keeps every key of that entry.
test("opencode keeps the permission entry of the adapter beside the limit", async () => {
  for (const options of [
    { readOnly: true },
    { noShell: true },
    { readOnly: true, noShell: true },
  ]) {
    await turn({ model: "acme/big" }, { ...options, contextLimit: null });
    const without = configOf(turns.at(-1).options);
    const withLimit = configOf(await turn({ model: "acme/big", sessionId: "sess-oc" }, options));

    expect(withLimit).toEqual({
      ...without,
      providers: { acme: { models: { big: { limit: { input: 200_000 } } } } },
    });
  }
});

// Usefulness: verifies every key of an operator config stays, and the output and context limits an
// operator set are not changed.
test("opencode keeps every key of the operator config", async () => {
  const operator = {
    theme: "x",
    plugins: ["operator-plugin"],
    providers: {
      acme: {
        name: "Acme",
        models: { big: { name: "Big", limit: { output: 1_000 } }, other: { name: "O" } },
      },
    },
  };
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", JSON.stringify(operator));

  const options = await turn({ model: "acme/big" });

  expect(configOf(options)).toEqual({
    ...operator,
    providers: {
      acme: {
        name: "Acme",
        models: {
          big: { name: "Big", limit: { output: 1_000, input: 200_000 } },
          other: { name: "O" },
        },
      },
    },
  });
  expect(configOf(discoveries.at(-1).options).plugins).toEqual([
    "operator-plugin",
    expect.objectContaining({ options: expect.any(Object) }),
  ]);
});

// Usefulness: verifies a config with only the legacy `provider` key stays in that form, because a
// `providers` key makes OpenCode drop every `provider` entry.
test("opencode writes the legacy form into a legacy operator config", async () => {
  const operator = {
    provider: { acme: { options: { a: 1 }, models: { big: { name: "Big" } } } },
  };
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", JSON.stringify(operator));

  const options = await turn({ model: "acme/big" });

  expect(configOf(options)).toEqual({
    provider: {
      acme: {
        options: { a: 1 },
        models: {
          big: { name: "Big", limit: { context: 1_000_000, output: 64_000, input: 200_000 } },
        },
      },
    },
  });
});

// Usefulness: verifies an operator config that cannot take the setting stays as the operator wrote
// it, with one warning.
test("opencode leaves an operator config it cannot merge", async () => {
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", "// jsonc\n{}");

  const options = await turn({ model: "acme/big" });

  expect(options.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  expect(turns).toHaveLength(1);
  expect(logWarn).toHaveBeenCalledTimes(1);
});

// Usefulness: verifies a turn with no limit, which `off` produces, starts no discovery process.
test("opencode starts no discovery when the run has no limit", async () => {
  const options = await turn({ model: "acme/big" }, { contextLimit: null });

  expect(discoveries).toEqual([]);
  expect(options.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
});

// Usefulness: verifies the startup file guard runs again after the discovery process, so a change
// that the discovery made stops the turn before its CLI starts (ADR 0317).
test("opencode stops before the turn when the startup files changed in the discovery", async () => {
  const checkStartupFiles = vi.fn(async () => ({ refused: true, error: "startup files changed" }));

  await expect(turn({ model: "acme/big" }, { checkStartupFiles })).rejects.toThrow(
    "startup files changed",
  );
  expect(discoveries).toHaveLength(1);
  expect(turns).toHaveLength(0);
});
