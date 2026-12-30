import {
  access,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removeAbandonedTurnTmpdir } from "../../src/lib/turn-tmpdir.mjs";
import { textEvent } from "./opencode-helpers.mjs";

// Lets one case fail the write of the plugin file after its directory exists.
const failWrite = vi.hoisted(() => ({ code: null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeFile: (path, ...rest) =>
      failWrite.code && String(path).endsWith("index.js")
        ? Promise.reject(Object.assign(new Error("write failed"), { code: failWrite.code }))
        : real.writeFile(path, ...rest),
  };
});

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
let turnDir;
let exports;

const newTurnDir = () => mkdtemp(join(tmpdir(), "al-"));

/** The inline config that a child of `exec` reads. */
const childConfig = (options) =>
  options.env && "OPENCODE_CONFIG_CONTENT" in options.env
    ? options.env.OPENCODE_CONFIG_CONTENT
    : process.env.OPENCODE_CONFIG_CONTENT;

beforeEach(async () => {
  // A new module instance per case, so each once-per-process warning starts unset.
  vi.resetModules();
  ({ runOpenCode } = await import("../../src/agents/opencode.mjs"));
  ({ exec } = await import("../../src/lib/exec.mjs"));
  ({ logWarn } = await import("../../src/lib/log.mjs"));
  vi.mocked(logWarn).mockClear();
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", undefined);
  turns = [];
  exports = [];
  failTurn = false;
  failWrite.code = null;
  turnDir = await newTurnDir();
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockImplementation(async (_command, args, options) => {
    if (args[0] === "session") {
      exports.push(childConfig(options));
      return { stdout: "{}", stderr: "" };
    }
    // The read of the stored rules before a resume: a session with no rule.
    if (args[0] === "api") return { stdout: '{"data":{"id":"sess-oc"}}', stderr: "" };
    const text = childConfig(options);
    let config = null;
    try {
      config = text === undefined ? null : JSON.parse(text);
    } catch {}
    const last = config?.plugins?.at(-1);
    const dir = String(last).includes("agent-loop-opencode-limit-") ? last : null;
    const source = dir ? await readFile(join(dir, "index.js"), "utf8") : null;
    turns.push({ args, text, config, dir, source });
    if (failTurn) throw Object.assign(new Error("failed"), { stdout: "", stderr: "" });
    return { stdout: textEvent("ok", "m1"), stderr: "" };
  });
});

afterEach(async () => {
  await rm(turnDir, { recursive: true, force: true });
});

const LIMIT = { tokens: 200_000, named: false };

async function turn(state = {}, options = {}) {
  const role = { kind: "opencode", sessionId: null, model: "acme/big", ...state };
  const env = "env" in options ? options.env : {};
  await runOpenCode(role, "prompt", {
    cwd: "/dir",
    contextLimit: LIMIT,
    ...options,
    env: env && { TMPDIR: turnDir, ...env },
  });
  return turns.at(-1);
}

const gone = (path) =>
  access(path).then(
    () => false,
    () => true,
  );

/** Loads the plugin of one turn and runs its setup on `context`, which defaults to a model hook. */
async function loadPlugin(source, context) {
  const dir = await mkdtemp(join(tmpdir(), "limit-plugin-test-"));
  try {
    const file = join(dir, "plugin.mjs");
    await writeFile(file, source, "utf8");
    const { default: plugin } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    let transform;
    await plugin.setup(
      context ?? {
        model: {
          transform: async (apply) => {
            transform = apply;
          },
        },
      },
    );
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
// process, and start no other CLI. The plugin stays in the turn directory.
test("opencode loads the limit plugin in the turn process on first and resumed turns", async () => {
  for (const sessionId of [null, "sess-oc"]) {
    const { args, config, dir } = await turn({ sessionId });

    expect(args[0]).toBe("run");
    expect(config).toEqual({ plugins: [dir] });
    expect(isAbsolute(dir)).toBe(true);
    expect(dirname(dir)).toBe(turnDir);
  }
  // Besides the two turns, only the session exports of the adapter run.
  const commands = vi.mocked(exec).mock.calls.map(([, args]) => args[0]);
  expect(commands.filter((command) => command !== "session")).toEqual(["run", "run"]);
});

// Usefulness: verifies the transform lowers only `limit.input`, to the run limit. It never raises a
// limit, and skips a model with no known window.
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

// Usefulness: verifies a nested run with another limit gets its own plugin id. OpenCode loads one
// plugin per id, so one id could hide the inner limit.
test("opencode gives each limit its own plugin id", async () => {
  const first = await loadPlugin((await turn()).source);
  const second = await loadPlugin(
    (await turn({}, { contextLimit: { tokens: 100_000, named: true } })).source,
  );

  expect(second.id).not.toBe(first.id);
});

// Usefulness: verifies worker, reviewer, orchestrator, denial, and excerpt turns keep the config of
// the adapter and add only the limit plugin, last. A no-shell worker turn also holds the removal
// deny entry before it.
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

    const deny =
      options.noShell && !options.readOnly
        ? [expect.stringContaining("agent-loop-opencode-limit-")]
        : [];
    expect(without?.plugins ?? []).toEqual(deny);
    expect(config).toEqual({ ...without, plugins: [...deny, dir] });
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

    expect(text).toBe(operator);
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

/** Runs an outer turn, removes its turn directory, and makes its config the inherited one. */
async function inheritOuter(options) {
  const outerDir = await newTurnDir();
  const { text, dir } = await turn(
    {},
    { env: { TMPDIR: outerDir }, contextLimit: { tokens: 150_000, named: true }, ...options },
  );
  await rm(outerDir, { recursive: true, force: true });
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", text);
  return dir;
}

const OPERATOR = JSON.stringify({
  plugin: ["legacy-plugin"],
  plugins: ["operator-plugin", { package: "other" }, "/plugins/agent-loop-opencode-limit"],
});

// Usefulness: verifies a nested turn and its session export carry no plugin entry of an outer run,
// also when its path is gone. Every operator entry stays. The inner value is smaller, larger, the
// default, or off.
test("opencode removes the plugin entry of an outer run from the inherited config", async () => {
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", OPERATOR);
  const outer = await inheritOuter();
  expect(await gone(outer)).toBe(true);
  const operatorEntries = JSON.parse(OPERATOR).plugins;

  for (const contextLimit of [
    { tokens: 100_000, named: true },
    { tokens: 300_000, named: true },
    LIMIT,
    null,
  ]) {
    for (const options of [{}, { excerptDir: "/excerpts" }]) {
      exports.length = 0;
      const { config, dir, source } = await turn({}, { ...options, contextLimit });

      const kept = contextLimit === null ? operatorEntries : [...operatorEntries, dir];
      expect(config.plugin).toEqual(["legacy-plugin"]);
      expect(config.plugins).toEqual(kept);
      if (contextLimit) expect(source).toContain(`context-limit-${contextLimit.tokens}"`);
      expect(exports.map((text) => JSON.parse(text).plugins)).toEqual([operatorEntries]);
    }
  }
});

// Usefulness: verifies a nested turn reads no inline config when the outer run added the only one.
// A read-only or policy turn keeps only its own config.
test("opencode reads no inline config when an outer run added the only one", async () => {
  const outer = await inheritOuter();
  exports.length = 0;

  expect((await turn({}, { contextLimit: null })).text).toBeUndefined();
  expect(exports).toEqual([undefined]);
  const readOnly = await turn({}, { readOnly: true, contextLimit: null });
  expect(readOnly.config.plugins).toBeUndefined();
  // A no-shell worker turn holds its own removal deny entry only.
  const noShell = await turn({}, { noShell: true, contextLimit: null });
  expect(noShell.config.plugins).toHaveLength(1);
  expect(noShell.config.plugins).not.toContain(outer);
});

// Usefulness: verifies a plugin that cannot be written never stops the turn. A missing parent, a
// missing private directory, and a write failure each warn once and leave nothing.
test("opencode runs the turn with no limit when the plugin cannot be written", async () => {
  for (const [env, writeCode, expected] of [
    [{ TMPDIR: join(turnDir, "missing") }, null, "ENOENT"],
    [null, null, "no private temporary directory"],
    [{}, "ENOSPC", "ENOSPC"],
  ]) {
    vi.mocked(logWarn).mockClear();
    failWrite.code = writeCode;

    const { text } = await turn({}, { env });

    expect(text).toBeUndefined();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarn).mock.calls[0][0]).toContain(expected);
    expect(await readdir(turnDir)).toEqual([]);
  }
});

// Usefulness: verifies the recovery of a turn directory that an abrupt exit left removes the plugin
// file with it.
test("the recovery of an abandoned turn directory removes the plugin", async () => {
  const { dir } = await turn();
  const info = await stat(turnDir, { bigint: true });

  await removeAbandonedTurnTmpdir(
    {
      dir: turnDir,
      parentReal: dirname(await realpath(turnDir)),
      device: String(info.dev),
      inode: String(info.ino),
      // A pid above every platform maximum names no process.
      child: { pid: 2 ** 30 },
    },
    undefined,
    { readTable: async () => [] },
  );

  expect(await gone(dir)).toBe(true);
});

/** A provider or catalog editor over `records`, and the limits that its updates leave. */
function editor(records) {
  const update = (providerID, id, change) =>
    change(records.find((record) => record.provider.id === providerID).models.get(id));
  return { provider: { list: () => records }, update };
}

const sourceModels = () => [
  {
    provider: { id: "acme" },
    models: new Map([
      ["big", { limit: { context: 1_000_000, output: 8_000 } }],
      ["small", { limit: { context: 128_000, output: 8_000 } }],
    ]),
  },
];

const limitsIn = (records) =>
  Object.fromEntries([...records[0].models].map(([id, { limit }]) => [id, limit.input]));

// Usefulness: verifies OpenCode 2.0.4 and later also gets the cap on the source definitions, from
// which an alias copies its base model.
test("the limit plugin lowers the source models of the provider hook", async () => {
  const records = sourceModels();
  const hooks = {};
  await loadPlugin((await turn()).source, {
    provider: { transform: async (apply) => (hooks.provider = apply) },
    model: { transform: async (apply) => (hooks.model = apply) },
  });
  const { provider, update } = editor(records);
  hooks.provider({ ...provider, models: { update } });

  expect(limitsIn(records)).toEqual({ big: 200_000, small: undefined });
  expect(hooks.model).toBeTypeOf("function");
});

// Usefulness: verifies OpenCode 2.0.0 to 2.0.3, which has only the catalog hook, gets the cap.
test("the limit plugin lowers the models of the catalog hook", async () => {
  const records = sourceModels();
  let apply;
  await loadPlugin((await turn()).source, {
    catalog: { transform: async (hook) => (apply = hook) },
  });
  const { provider, update } = editor(records);
  apply({ provider, model: { update } });

  expect(limitsIn(records)).toEqual({ big: 200_000, small: undefined });
});

// Usefulness: verifies a runtime with none of the hooks loads the plugin without a throw.
test("the limit plugin does not throw when the runtime has no hook", async () => {
  const { source } = await turn();

  await expect(loadPlugin(source, {})).resolves.toBeDefined();
  await expect(loadPlugin(source, { model: {}, catalog: {}, provider: {} })).resolves.toBeDefined();
});
