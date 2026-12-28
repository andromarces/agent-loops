import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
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

let runOpenCode;
let exec;
let logWarn;
let turns;
let failTurn;

beforeEach(async () => {
  // A new module instance per case, so each once-per-process warning starts unset.
  vi.resetModules();
  ({ runOpenCode } = await import("../../src/agents/opencode.mjs"));
  ({ exec } = await import("../../src/lib/exec.mjs"));
  ({ logWarn } = await import("../../src/lib/log.mjs"));
  vi.mocked(logWarn).mockClear();
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", undefined);
  turns = [];
  failTurn = false;
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockImplementation(async (_command, args, options) => {
    if (args[0] === "session") return { stdout: "{}", stderr: "" };
    const text = options.env?.OPENCODE_CONFIG_CONTENT;
    const config = text === undefined ? null : JSON.parse(text);
    const last = config?.plugins?.at(-1);
    const dir = String(last).includes("agent-loop-opencode-limit-") ? last : null;
    // The plugin exists only while the turn process runs, so the double reads it here.
    const source = dir ? await readFile(join(dir, "index.js"), "utf8") : null;
    turns.push({ args, text, config, dir, source });
    if (failTurn) throw Object.assign(new Error("failed"), { stdout: "", stderr: "" });
    return { stdout: textEvent("ok", "m1"), stderr: "" };
  });
});

const LIMIT = { tokens: 200_000, named: false };

async function turn(state = {}, options = {}) {
  const role = { kind: "opencode", sessionId: null, model: "acme/big", ...state };
  await runOpenCode(role, "prompt", { cwd: "/dir", contextLimit: LIMIT, ...options });
  return turns.at(-1);
}

const gone = (path) =>
  access(path).then(
    () => false,
    () => true,
  );

/** Loads the plugin of one turn and returns its id and model transform. */
async function loadPlugin(source) {
  const dir = await mkdtemp(join(tmpdir(), "limit-plugin-test-"));
  try {
    const file = join(dir, "plugin.mjs");
    await writeFile(file, source, "utf8");
    const { default: plugin } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    let transform;
    await plugin.setup({
      model: {
        transform: async (apply) => {
          transform = apply;
        },
      },
    });
    return { id: plugin.id, transform };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const model = (id, limit) => ({ providerID: "acme", id, name: id, limit });

/** The model list after the transform of one plugin. */
function transformed(transform, models) {
  const state = structuredClone(models);
  transform({
    list: () => structuredClone(state),
    update: (providerID, id, change) =>
      change(state.find((entry) => entry.providerID === providerID && entry.id === id)),
  });
  return state;
}

// Usefulness: verifies a first and a resumed turn add the limit plugin to the config of the turn
// process itself, start no other CLI process, and remove the plugin after the turn.
test("opencode loads the limit plugin in the turn process on first and resumed turns", async () => {
  for (const sessionId of [null, "sess-oc"]) {
    const { args, config, dir } = await turn({ sessionId });

    expect(args[0]).toBe("run");
    expect(config).toEqual({ plugins: [dir] });
    expect(isAbsolute(dir)).toBe(true);
    expect(await gone(dir)).toBe(true);
  }
  // Besides the two turns, only the session exports of the adapter run.
  const commands = vi.mocked(exec).mock.calls.map(([, args]) => args[0]);
  expect(commands.filter((command) => command !== "session")).toEqual(["run", "run"]);
});

// Usefulness: verifies the transform lowers only `limit.input`, to the run limit, and never raises
// a smaller input or context limit or sets one for a model with no known window.
test("the limit plugin lowers limit.input and changes nothing else", async () => {
  const { source } = await turn();
  const { transform } = await loadPlugin(source);
  const models = [
    model("big", { context: 1_000_000, output: 64_000 }),
    model("split", { context: 400_000, input: 272_000, output: 128_000 }),
    model("small", { context: 128_000, output: 8_000 }),
    model("capped", { context: 1_000_000, input: 90_000, output: 8_000 }),
    model("equal", { context: 200_000, output: 8_000 }),
    model("unknown", { context: 0, output: 0 }),
  ];

  expect(transformed(transform, models)).toEqual([
    model("big", { context: 1_000_000, input: 200_000, output: 64_000 }),
    model("split", { context: 400_000, input: 200_000, output: 128_000 }),
    ...models.slice(2),
  ]);
});

// Usefulness: verifies a nested run with another limit gets its own plugin id, because OpenCode
// loads one plugin per id, so an inherited entry cannot hide the inner limit.
test("opencode gives each limit its own plugin id", async () => {
  const first = await loadPlugin((await turn()).source);
  const second = await loadPlugin(
    (await turn({}, { contextLimit: { tokens: 100_000, named: true } })).source,
  );

  expect(second.id).not.toBe(first.id);
});

// Usefulness: verifies worker, reviewer, orchestrator, denial, and excerpt turns keep the config of
// the adapter and add only the plugin.
test("opencode keeps the config of the adapter beside the plugin", async () => {
  for (const options of [
    { role: "orchestrator" },
    { readOnly: true },
    { noShell: true },
    { noBrowser: true },
    { readOnly: true, noShell: true, noBrowser: true },
    { excerptDir: "/excerpts" },
  ]) {
    const without = (await turn({}, { ...options, contextLimit: null })).config;
    const { config, dir } = await turn({ sessionId: "sess-oc" }, options);

    expect(config).toEqual({ ...without, plugins: [dir] });
  }
});

// Usefulness: verifies an inline operator config in JSONC keeps every key and every plugin entry of
// both forms, with the limit plugin added last.
test("opencode keeps an inline operator config, JSONC included", async () => {
  const operator = `{
    // operator comment
    "theme": "x",
    "plugin": ["legacy-plugin"],
    "plugins": ["operator-plugin", { "package": "other", "options": { "a": 1 } }],
    "provider": { "acme": { "models": { "big": { "limit": { "context": 1, "output": 2 } } } } },
    "permissions": [{ "action": "shell", "resource": "*", "effect": "deny" }],
  }`;
  const kept = {
    theme: "x",
    plugin: ["legacy-plugin"],
    provider: { acme: { models: { big: { limit: { context: 1, output: 2 } } } } },
    permissions: [{ action: "shell", resource: "*", effect: "deny" }],
  };
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", operator);

  for (const options of [{}, { excerptDir: "/excerpts" }]) {
    const { config, dir } = await turn({}, options);

    expect(config).toEqual({
      ...kept,
      plugins: ["operator-plugin", { package: "other", options: { a: 1 } }, dir],
    });
  }
  const privateEnv = await turn({}, { env: { OPENCODE_CONFIG_CONTENT: '{"theme":"y"}' } });
  expect(privateEnv.config).toEqual({ theme: "y", plugins: [privateEnv.dir] });
});

// Usefulness: verifies a config that cannot take the plugin reaches the CLI unchanged, with one
// warning that holds no config text.
test("opencode leaves a config it cannot merge", async () => {
  const unmergeable = ['{"apiKey": "secret-value"', '{"plugins":"secret-value"}', "[]"];
  for (const operator of unmergeable) {
    vi.stubEnv("OPENCODE_CONFIG_CONTENT", operator);

    const { text } = await turn();

    expect(text).toBeUndefined();
  }
  expect(turns).toHaveLength(unmergeable.length);
  expect(logWarn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(logWarn).mock.calls)).not.toContain("secret-value");
});

// Usefulness: verifies a turn with no limit, which `off` produces, adds no config.
test("opencode adds no config when the run has no limit", async () => {
  const { text } = await turn({}, { contextLimit: null });

  expect(text).toBeUndefined();
});

// Usefulness: verifies a failed turn still removes the plugin.
test("opencode removes the plugin after a failed turn", async () => {
  failTurn = true;

  await expect(turn()).rejects.toThrow();

  expect(turns).toHaveLength(1);
  expect(await gone(turns[0].dir)).toBe(true);
});
