import { expect, test, vi } from "vite-plus/test";

// The first temp-dir creation fails, as an unavailable temp root does. Every later creation is real.
const fsMock = vi.hoisted(() => ({ failFirst: true }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  let created = 0;
  return {
    ...real,
    default: real,
    mkdtemp: async (...args) => {
      created += 1;
      if (fsMock.failFirst && created === 1) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      return real.mkdtemp(...args);
    },
  };
});

const { default: setup } = await import("./git-template-setup.mjs");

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
