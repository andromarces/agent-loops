import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import { removePath } from "./fs-helpers.mjs";

// An armed temp-dir creation fails once, as an unavailable temp root does. Every other one is real.
const fsMock = vi.hoisted(() => ({ failNext: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    default: real,
    mkdtemp: async (...args) => {
      if (fsMock.failNext) {
        fsMock.failNext = false;
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      return real.mkdtemp(...args);
    },
  };
});

const {
  default: setup,
  LINKED_TEMPLATE_KEY,
  TEMPLATE_KEY,
} = await import("./git-template-setup.mjs");

const TURN_ENV = [
  "AGENT_LOOP_TEST_SLOT_LOG",
  "GIT_TRACE2_EVENT",
  "GIT_TRACE2_EVENT_BRIEF",
  "GIT_TRACE2_MAX_FILES",
];

// Usefulness: ADR 0207 — a failed first temp-dir creation must restore the four turn environment
// values before it rethrows, so a failed global setup never leaves the runner without them.
test("a failed first temp-dir creation restores the turn environment", async () => {
  const before = Object.fromEntries(TURN_ENV.map((name) => [name, process.env[name]]));
  const values = Object.fromEntries(TURN_ENV.map((name, index) => [name, `value-${index}`]));
  Object.assign(process.env, values);
  fsMock.failNext = true;
  try {
    await expect(setup({})).rejects.toMatchObject({ code: "ENOENT" });
    expect(Object.fromEntries(TURN_ENV.map((name) => [name, process.env[name]]))).toEqual(values);
  } finally {
    for (const name of TURN_ENV) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});

// Usefulness: the global setup gives the template a fixed branch and object format, whatever the
// developer's `init.*` settings are. Not redundant: the other test covers only a failed setup.
test("the template ignores the developer's init settings", async () => {
  // The outer global setup can set GIT_DEFAULT_HASH, which would override the config file here.
  const names = [...TURN_ENV, "GIT_CONFIG_GLOBAL", "GIT_DEFAULT_HASH"];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const values = Object.fromEntries(TURN_ENV.map((name, index) => [name, `value-${index}`]));
  const config = await mkdtemp(join(tmpdir(), "init-settings-"));
  const provided = {};
  let teardown;
  try {
    const file = join(config, "gitconfig");
    await writeFile(file, "[init]\n\tdefaultBranch = run\n\tdefaultObjectFormat = sha256\n");
    process.env.GIT_CONFIG_GLOBAL = file;
    delete process.env.GIT_DEFAULT_HASH;
    Object.assign(process.env, values);

    teardown = await setup({ provide: (key, value) => (provided[key] = value) });

    // A repository that a test creates later takes the object format of the template.
    const later = join(config, "later.git");
    await execa("git", ["init", "--bare", later]);
    const format = await execa("git", ["rev-parse", "--show-object-format"], { cwd: later });
    expect(format.stdout).toBe("sha1");

    const template = provided[TEMPLATE_KEY];
    const read = async (...args) => (await execa("git", args, { cwd: template })).stdout;
    expect(await read("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await read("rev-parse", "--show-object-format")).toBe("sha1");

    await teardown();
    teardown = undefined;
    expect(existsSync(template)).toBe(false);
    expect(existsSync(provided[LINKED_TEMPLATE_KEY].main)).toBe(false);
    expect(Object.fromEntries(TURN_ENV.map((name) => [name, process.env[name]]))).toEqual(values);
    expect(process.env.GIT_DEFAULT_HASH).toBeUndefined();
  } finally {
    await teardown?.();
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    await removePath(config);
  }
});
