import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vite-plus/test";
import { removePath } from "./fs-helpers.mjs";

const TMP_VARS = ["TMPDIR", "TEMP", "TMP"];
// XDG_CONFIG_HOME and COPILOT_HOME point at real user configuration directories on many hosts,
// so they are pointed at the per-file directory too and the installer tests never read or write
// the user's config.
const CONFIG_HOME_VARS = ["XDG_CONFIG_HOME", "COPILOT_HOME"];
// Roots that an agent-loop turn pins in its children (issues #955, #970, #1022). A pin inherited
// by a suite would send its writes to the real machine-wide root, so each is unset for the file.
const ROOT_VARS = [
  "AGENT_LOOP_RUNS_ROOT",
  "AGENT_LOOP_TEST_SLOTS_ROOT",
  "AGENT_LOOP_SESSION_RECORDS_ROOT",
  "AGENT_LOOP_BODY_LOCKS_ROOT",
];
// The turn runtime also lists its own temporary directories in this variable (issue #1087). A suite
// that inherits it would make the installer treat the system temporary directory as a temporary root
// and refuse every fixture below the per-file directory, so it is unset for the file as well.
const INHERITED_TMPDIR_VAR = "AGENT_LOOP_INHERITED_TMPDIR";
// A suite that inherits the slot log or the trace2 target of the worker turn that runs it would
// write into that turn's evidence, so the tests of ADR 0207 unset both for the file.
const SLOT_LOG_VAR = "AGENT_LOOP_TEST_SLOT_LOG";
const TRACE2_EVENT_VAR = "GIT_TRACE2_EVENT";
const TRACE2_BRIEF_VAR = "GIT_TRACE2_EVENT_BRIEF";
const TRACE2_MAX_FILES_VAR = "GIT_TRACE2_MAX_FILES";
const UNSET_VARS = [
  ...ROOT_VARS,
  INHERITED_TMPDIR_VAR,
  SLOT_LOG_VAR,
  TRACE2_EVENT_VAR,
  TRACE2_BRIEF_VAR,
  TRACE2_MAX_FILES_VAR,
];
const CLI_HOME_VARS = ["CODEX_HOME", "CLAUDE_CONFIG_DIR"];
const ISOLATED_VARS = [...TMP_VARS, ...CONFIG_HOME_VARS, ...UNSET_VARS, ...CLI_HOME_VARS];

/**
 * Points `os.tmpdir()` at a per-file directory, so that anything `src` creates
 * under it (the installer lock directory, the default runs root) is removed
 * with the file and never reaches the real OS temp directory. The inherited
 * `AGENT_LOOP_*_ROOT` pins and `AGENT_LOOP_INHERITED_TMPDIR` are unset, so those defaults follow the per-file directory; a test
 * that needs a root sets it explicitly. Each `enter` saves the variables it finds, and the matching `exit` restores them on every path
 * and removes the directory only when that `enter` created one, so nested entry unwinds in order. `makeDir` and `removeDir` are seams for the failure-path test.
 */
export function createTmpdirIsolation({ makeDir = mkdtemp, removeDir = removePath } = {}) {
  // One frame per `enter`, so a nested or repeated entry restores the state it found, and the
  // outermost `exit` hands back the inherited values.
  const frames = [];
  return {
    async enter() {
      const frame = {
        original: Object.fromEntries(ISOLATED_VARS.map((name) => [name, process.env[name]])),
      };
      frames.push(frame);
      frame.root = await makeDir(join(tmpdir(), "test-tmp-"));
      for (const name of [...TMP_VARS, ...CONFIG_HOME_VARS]) {
        process.env[name] = frame.root;
      }
      for (const name of UNSET_VARS) {
        delete process.env[name];
      }
      process.env.CODEX_HOME = join(frame.root, "codex-home");
      process.env.CLAUDE_CONFIG_DIR = join(frame.root, "claude-home");
    },
    async exit() {
      const frame = frames.pop();
      if (!frame) return;
      for (const name of ISOLATED_VARS) {
        if (frame.original[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = frame.original[name];
        }
      }
      if (frame.root) {
        await removeDir(frame.root);
      }
    },
  };
}

const isolation = createTmpdirIsolation();
beforeAll(isolation.enter);
afterAll(isolation.exit);
