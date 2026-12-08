import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** A machine-wide directory: the environment variable `envName` when non-empty, else `<os tmpdir>/agent-loops/<leaf>`. */
export function tmpRoot(envName, leaf) {
  const override = process.env[envName];
  return override ? resolve(override) : join(tmpdir(), "agent-loops", leaf);
}

// Every machine-wide root, keyed by purpose. Each entry names the environment variable that
// overrides the root and its leaf under `<os tmpdir>/agent-loops`. The table is the only place a
// root name is defined, so a root that a reader resolves is also a root that every child turn
// inherits through `rootPins`.
const ROOTS = {
  runs: { env: "AGENT_LOOP_RUNS_ROOT", leaf: "runs" },
  testSlots: { env: "AGENT_LOOP_TEST_SLOTS_ROOT", leaf: "test-slots" },
  sessionRecords: { env: "AGENT_LOOP_SESSION_RECORDS_ROOT", leaf: "session-records" },
  // The body-lock root is always pinned, so a relative override resolves once against the
  // parent's OS temp directory before a turn directory exists, and every child turn inherits the
  // same absolute lock root.
  bodyLocks: {
    env: "AGENT_LOOP_BODY_LOCKS_ROOT",
    leaf: "body-locks",
    base: tmpdir,
    alwaysPin: true,
  },
};

/**
 * The path of the machine-wide root `name`. `tmpRoot` resolves it, except that a root with a
 * `base` resolves a relative override against that base instead of the current directory.
 */
export function rootPath(name) {
  const { env, leaf, base } = ROOTS[name];
  return base && process.env[env] ? resolve(base(), process.env[env]) : tmpRoot(env, leaf);
}

/**
 * The environment entries that pin the runs root, the test-slot directory, and the session-record
 * directory of a child to the paths that this process resolves, so a `TMP`, `TEMP`, or `TMPDIR`
 * override inside the child cannot move them. A root that the user set to a
 * non-empty value is left out, because an empty value counts as unset and a kept empty value would
 * let the child's `TMP` move the root. A root with `alwaysPin` is pinned whether it is unset,
 * relative, or absolute, so a child turn cannot resolve it against its own temporary directory.
 */
export function rootPins() {
  const pins = {};
  for (const [name, { env, alwaysPin }] of Object.entries(ROOTS)) {
    if (alwaysPin || !process.env[env]) pins[env] = rootPath(name);
  }
  return pins;
}

/** The slot directory: `AGENT_LOOP_TEST_SLOTS_ROOT`, else `<os tmpdir>/agent-loops/test-slots`. */
export const slotsRoot = () => rootPath("testSlots");

/**
 * The issue and pull request body lock directory: `AGENT_LOOP_BODY_LOCKS_ROOT`, else
 * `<os tmpdir>/agent-loops/body-locks`. A relative override resolves against `<os tmpdir>`.
 */
export const bodyLocksRoot = () => rootPath("bodyLocks");
