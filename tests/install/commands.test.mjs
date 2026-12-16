import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";
import { main as cliMain } from "../../src/cli.mjs";
import { HARNESS_MISMATCH_EXIT, runHarnessCheckCommand } from "../../src/harness-check.mjs";
import { ProcessReadError } from "../../src/lib/process-ancestry.mjs";
import { restoreAgentLoopHome } from "../env-helpers.mjs";
import { setVerbose } from "../../src/lib/log.mjs";
import { makeHome, cleanupHomes } from "./install-helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

// The interactive prompt reads its answer from this stub instead of a terminal.
// A set `failure` makes the prompt reject, as a closed or canceled terminal does.
const prompt = vi.hoisted(() => ({ answer: "", failure: null, questions: [] }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async (text) => {
      prompt.questions.push(String(text));
      if (prompt.failure) {
        throw prompt.failure;
      }
      return prompt.answer;
    },
    close() {},
  }),
}));

afterEach(cleanupHomes);

// Usefulness: verifies the CLI wiring — `install --dry-run` returns success
// without writing, and `harness-check` fails before any harness table is read
// for an unknown or missing harness name.
test("CLI dispatches install, uninstall, and harness-check", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "claude", "--yes", "--dry-run"]);
    expect(process.exitCode).toBe(0);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);

    process.exitCode = 0;
    await cliMain(["uninstall", "--yes"]);
    expect(process.exitCode).toBe(0);

    process.exitCode = 0;
    await cliMain(["harness-check", "not-a-harness"]);
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    await cliMain(["harness-check"]);
    expect(process.exitCode).toBe(1);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#210) — install and uninstall accept the
// inline `--harness=<list>` form.
test("CLI install and uninstall accept --harness=<list>", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness=claude,codex", "--yes"]);
    expect(process.exitCode).toBe(0);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(true);

    process.exitCode = 0;
    await cliMain(["uninstall", "--harness=claude,codex", "--yes"]);
    expect(process.exitCode).toBe(0);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#210) — the install parser rejects an inline
// value on a boolean flag with a clear error instead of ignoring it.
test("CLI install rejects --verbose=1", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const errors = [];
  const originalError = console.error;
  console.log = () => {};
  console.error = (message) => errors.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain(["install", "--verbose=1", "--yes"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--verbose does not take a value.");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: --verbose names the lock, each target write, and the manifest write on install and uninstall.
test("CLI install and uninstall --verbose log the lock, target writes, and manifest", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const originalError = console.error;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  console.error = () => {};
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "claude", "--yes", "--verbose"]);
    expect(process.exitCode).toBe(0);
    const installed = lines.join("\n");
    expect(installed).toContain("debug: taking the install manifest lock");
    expect(installed).toContain("debug: write settings target");
    expect(installed).toContain("debug: write file target");
    expect(installed).toContain("debug: write install manifest");

    lines.length = 0;
    process.exitCode = 0;
    await cliMain(["uninstall", "--harness", "claude", "--yes", "--verbose"]);
    expect(process.exitCode).toBe(0);
    const removed = lines.join("\n");
    expect(removed).toContain("debug: taking the install manifest lock");
    expect(removed).toContain("debug: delete settings target");
    expect(removed).toContain("debug: delete file target");
    expect(removed).toContain("debug: remove install manifest");

    lines.length = 0;
    process.exitCode = 0;
    await cliMain(["uninstall", "--harness", "claude", "--yes", "--verbose"]);
    expect(process.exitCode).toBe(0);
    const absent = lines.join("\n");
    expect(absent).toContain("debug: taking the install manifest lock");
    expect(absent).not.toContain("debug: remove install manifest");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    setVerbose(false);
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#186) — install and uninstall print their own
// usage that lists --verbose for --help and -h, and exit 0. Verifies acceptance (#419) — usage goes to
// stdout only; the stderr-empty check is not redundant because the stdout
// assertion alone passes when usage is also written to stderr.
test.each([
  [
    "install",
    "--help",
    "Usage: agent-loop install [--harness <list>] [--yes] [--dry-run] [--verbose]",
  ],
  ["install", "-h", "Usage: agent-loop install [--harness <list>] [--yes] [--dry-run] [--verbose]"],
  [
    "uninstall",
    "--help",
    "Usage: agent-loop uninstall [--harness <list>] [--yes] [--dry-run] [--verbose]",
  ],
  [
    "uninstall",
    "-h",
    "Usage: agent-loop uninstall [--harness <list>] [--yes] [--dry-run] [--verbose]",
  ],
])("CLI %s %s prints usage to stdout only and exits 0", async (command, flag, usage) => {
  const originalLog = console.log;
  const originalError = console.error;
  const lines = [];
  const errors = [];
  console.log = (message) => lines.push(String(message));
  console.error = (message) => errors.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain([command, flag]);
    expect(process.exitCode).toBe(0);
    expect(lines.join("\n")).toContain(usage);
    expect(errors).toEqual([]);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#186) — an unknown flag exits 1 with an
// error. Verifies acceptance (#419) — the error goes to stderr only; the
// stdout-empty check is not redundant because the stderr assertion alone passes
// when the error is also written to stdout.
test.each(["install", "uninstall"])(
  "CLI %s rejects an unknown flag on stderr only",
  async (command) => {
    const originalLog = console.log;
    const originalError = console.error;
    const lines = [];
    const errors = [];
    console.log = (message) => lines.push(String(message));
    console.error = (message) => errors.push(String(message));
    try {
      process.exitCode = 0;
      await cliMain([command, "--nope"]);
      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toContain("Unknown argument: --nope");
      expect(lines).toEqual([]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      process.exitCode = 0;
    }
  },
);

// Usefulness: verifies acceptance (#1186) — sharing the flag walk with the run parsers must not
// let `install` take the run flags; the unknown-flag test above never names these four.
test.each(["--cwd=.", "--task=x", "--pr=1", "--require-ci=1"])(
  "CLI install still refuses the run flag %s",
  async (flag) => {
    const originalLog = console.log;
    const originalError = console.error;
    const errors = [];
    console.log = () => {};
    console.error = (message) => errors.push(String(message));
    try {
      process.exitCode = 0;
      await cliMain(["install", flag]);
      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toContain(`Unknown argument: ${flag}`);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      process.exitCode = 0;
    }
  },
);

// Usefulness: verifies acceptance (#215) — the install parser rejects an inline
// value on any boolean flag, empty or not, without a hand-maintained list.
test("CLI install rejects an inline value on a boolean flag", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const errors = [];
  const originalError = console.error;
  console.log = () => {};
  console.error = (message) => errors.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain(["install", "--dry-run=1", "--yes"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--dry-run does not take a value.");

    errors.length = 0;
    process.exitCode = 0;
    await cliMain(["install", "--yes="]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--yes does not take a value.");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#215) — an unknown inline argument keeps the
// `=value` segment in the error, so the whole token the user typed is reported.
test("CLI install reports the full unknown inline token", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const errors = [];
  const originalError = console.error;
  console.log = () => {};
  console.error = (message) => errors.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain(["install", "--nope=bar", "--yes"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Unknown argument: --nope=bar");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance (#210) — the inline form rejects an empty
// value at parse time, so `--harness=` cannot act as a silent no-op.
test("CLI install rejects --harness=", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalLog = console.log;
  const errors = [];
  const originalError = console.error;
  console.log = () => {};
  console.error = (message) => errors.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness=", "--yes"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Missing value for --harness.");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies the #151 exit-code contract — a harness mismatch exits
// with its own code (3), a match exits 0, and a check that cannot read the
// ancestry exits 1, so a skill can separate a refusal from a check that cannot
// run.
test("harness-check separates a harness mismatch from a check that cannot run", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => ({ harness: "claude", reason: null }),
    });
    expect(process.exitCode).toBe(0);

    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => ({ harness: "codex", reason: null }),
    });
    expect(process.exitCode).toBe(HARNESS_MISMATCH_EXIT);
    expect(HARNESS_MISMATCH_EXIT).not.toBe(1);

    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => ({ harness: null, reason: "top-of-tree" }),
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => {
        throw new Error("no process table");
      },
    });
    expect(process.exitCode).toBe(1);
  } finally {
    console.error = originalError;
    process.exitCode = 0;
  }
});

// Usefulness: verifies a walk that ends at a missing parent names the broken chain and the
// direct run step in one log line with exit 1, while the top-of-tree message stays unchanged.
test("harness-check names a missing parent chain and keeps the top-of-tree message", async () => {
  const originalError = console.error;
  const errors = [];
  console.error = (text) => errors.push(String(text));
  try {
    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => ({ harness: null, reason: "missing-parent" }),
    });
    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("the parent process no longer exists");
    expect(errors[0]).toContain("chain above this shell is broken");
    expect(errors[0]).toContain("Run the command directly in the tool shell");
    expect(errors[0]).toContain("not through a nested bash <script>");
    expect(errors[0]).toContain("Not starting a run.");

    process.exitCode = 0;
    errors.length = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => ({ harness: null, reason: "top-of-tree" }),
    });
    expect(process.exitCode).toBe(1);
    expect(errors).toEqual([
      "[agent-loop] error: no known harness process was found above this shell, so not claude. Not starting a run.",
    ]);
  } finally {
    console.error = originalError;
    process.exitCode = 0;
  }
});

// Usefulness: verifies `harness-check` hands its cancel signal to the lookup and ends a canceled
// read with exit 130, not the exit 1 of a failed read, so a caller can tell a cancel apart (#729).
test("harness-check passes its cancel signal to the lookup and exits 130 on a cancel", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const controller = new AbortController();
    let received;
    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      signal: controller.signal,
      lookup: async (options) => {
        received = options;
        return { harness: "claude", reason: null };
      },
    });
    expect(received.signal).toBe(controller.signal);
    expect(process.exitCode).toBe(0);

    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      signal: controller.signal,
      lookup: async () => {
        throw new ProcessReadError("was canceled", { isCanceled: true });
      },
    });
    expect(process.exitCode).toBe(130);
  } finally {
    console.error = originalError;
    process.exitCode = 0;
  }
});

// Usefulness: verifies the acceptance text "Print the manual snippet instead" —
// the CLI prints the snippet on stdout when a settings file does not parse, so
// the maintainer can add the guard by hand.
test("CLI prints the manual snippet when a settings file does not parse", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const settingsPath = join(home, ".claude", "settings.json");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, "{ bad\n", "utf8");

  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (message) => logs.push(String(message));
  console.error = () => {};
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "claude", "--yes"]);
    expect(process.exitCode).toBe(1);
    expect(logs.join("\n")).toContain("hooks.PreToolUse");
    expect(existsSync(join(home, ".claude", "skills", "agent-loop", "SKILL.md"))).toBe(false);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies that the CLI output names a failed backup cleanup after a
// failed install write, and still reports the write error with exit code 1.
test("CLI install output names the backup cleanup failure and the write error", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const settingsPath = join(home, ".claude", "settings.json");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, '{"hooks":{"PreToolUse":[]}}\n', "utf8");
  const backupPath = `${settingsPath}.agent-loops-backup`;

  // Fail the settings write itself, and make the backup removal fail with a
  // non-empty directory in its place.
  const fsutil = await import("../../src/install/fsutil.mjs");
  const real = fsutil.writeTextAtomic;
  const spy = vi.spyOn(fsutil, "writeTextAtomic").mockImplementation(async (path, ...rest) => {
    if (path === settingsPath) {
      throw new Error("simulated settings write failure");
    }
    await real(path, ...rest);
    if (path === backupPath) {
      await rm(path, { force: true });
      await mkdir(join(path, "child"), { recursive: true });
    }
  });

  const lines = [];
  const originalError = console.error;
  console.error = (message) => lines.push(String(message));
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "claude", "--yes"]);
    const output = lines.join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).toContain("simulated settings write failure");
    expect(output).toContain(backupPath);
  } finally {
    spy.mockRestore();
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: verifies acceptance #200 — a post-install note longer than the
// 300-character log cap prints in full, so its final sentence (that the skill
// stops when the check cannot run or finds no harness ancestor) reaches the user.
test("CLI prints a post-install note past the log cap in full", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;

  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (message) => logs.push(String(message));
  console.error = () => {};
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "codex", "--yes"]);
    expect(process.exitCode).toBe(0);
    // Isolate the Codex note line: a truncated one drops its final sentence.
    const note = logs.find((line) => line.includes("The Codex skill lives in the shared"));
    expect(note).toBeDefined();
    expect(note.endsWith("finds no harness ancestor.")).toBe(true);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: acceptance (#490) — a process-table failure that is `null`, `undefined`, or has a
// throwing `message` getter still reaches the error log, and an ordinary Error keeps its message.
test.each([
  ["null", null, "null"],
  ["undefined", undefined, "undefined"],
  [
    "a throwing message getter",
    {
      get message() {
        throw new Error("getter");
      },
    },
    "could not read the process table",
  ],
  ["an ordinary Error", new Error("table gone"), "table gone"],
])("harness-check reports a lookup failure that throws %s", async (_name, thrown, expected) => {
  const errors = [];
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation((text) => errors.push(String(text)));
  try {
    process.exitCode = 0;
    await runHarnessCheckCommand(["claude"], {
      lookup: async () => {
        throw thrown;
      },
    });
    expect(errors.join("\n")).toContain(expected);
    expect(process.exitCode).toBe(1);
  } finally {
    errorSpy.mockRestore();
    process.exitCode = 0;
  }
});

// Usefulness: acceptance (#539) — a number selects the harness the menu prints at that
// position whatever is detected. Detection is empty here (PATH holds no CLI), so a number
// resolved against the detected list would select nothing instead.
// The test stdout is not a TTY, so the numbered fallback prompt handles the answer.
test.each([
  ["2", { codex: true, claude: false }],
  ["1,2", { codex: true, claude: true }],
])("CLI install resolves the answer %s against the menu positions", async (answer, installed) => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalPath = process.env.PATH;
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  process.env.PATH = home;
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  prompt.answer = answer;
  try {
    process.exitCode = 0;
    await cliMain(["install"]);
    expect(process.exitCode).toBe(0);
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(installed.codex);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(installed.claude);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.env.PATH = originalPath;
    if (ttyDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
    } else {
      delete process.stdin.isTTY;
    }
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: uninstall marks `[installed]`, so no `[detected]` label appears.
test("CLI uninstall labels an installed harness in the numbered prompt", async () => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalPath = process.env.PATH;
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  process.env.PATH = home;
  prompt.questions.length = 0;
  try {
    process.exitCode = 0;
    await cliMain(["install", "--harness", "claude"]);
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    prompt.answer = "1";
    await cliMain(["uninstall"]);
    expect(process.exitCode).toBe(0);
    const question = prompt.questions.at(-1);
    expect(question).toContain(" [installed]");
    expect(question).not.toContain(" [detected]");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.env.PATH = originalPath;
    if (ttyDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
    } else {
      delete process.stdin.isTTY;
    }
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: acceptance (#1070) — a bad menu answer in install or uninstall prints one
// `[agent-loop] error:` line, no stack trace, and exits 1, like every other refusal; a
// stack trace would mean the selection error escaped the command.
// The test stdout is not a TTY, so the numbered fallback prompt handles the answer.
test.each([
  ["install", "9", "No harness at position 9."],
  ["install", "0", "No harness at position 0."],
  ["install", "nope", "Unknown harness: nope. Choose from"],
  ["uninstall", "9", "No harness at position 9."],
  ["uninstall", "nope", "Unknown harness: nope. Choose from"],
])("CLI %s reports the bad menu answer %s as one error line", async (command, answer, message) => {
  const home = await makeHome();
  process.env.AGENT_LOOP_HOME = home;
  const originalPath = process.env.PATH;
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const originalLog = console.log;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  console.log = () => {};
  try {
    if (command === "uninstall") {
      await cliMain(["install", "--harness", "claude"]);
    }
    process.env.PATH = home;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    prompt.answer = answer;
    errorSpy.mockClear();
    process.exitCode = 0;
    await cliMain([command]);
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(command === "uninstall");
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
    const lines = errorSpy.mock.calls.map((call) => call.join(" "));
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith("[agent-loop] error: ")).toBe(true);
    expect(lines[0]).toContain(message);
    expect(lines[0]).not.toContain("    at ");
  } finally {
    console.log = originalLog;
    errorSpy.mockRestore();
    process.env.PATH = originalPath;
    if (ttyDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
    } else {
      delete process.stdin.isTTY;
    }
    restoreAgentLoopHome();
    process.exitCode = 0;
  }
});

// Usefulness: acceptance (#1070) — only a bad menu answer becomes an error line; a prompt
// failure (closed or canceled terminal) must reach the caller unchanged, not read as a
// selection error.
test.each(["install", "uninstall"])(
  "CLI %s lets a prompt failure propagate unchanged",
  async (command) => {
    const home = await makeHome();
    process.env.AGENT_LOOP_HOME = home;
    const originalPath = process.env.PATH;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const originalLog = console.log;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    console.log = () => {};
    const failure = new Error("readline closed");
    try {
      if (command === "uninstall") {
        await cliMain(["install", "--harness", "claude"]);
      }
      process.env.PATH = home;
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      prompt.failure = failure;
      errorSpy.mockClear();
      process.exitCode = 0;
      await expect(cliMain([command])).rejects.toBe(failure);
      expect(process.exitCode).toBe(0);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      prompt.failure = null;
      console.log = originalLog;
      errorSpy.mockRestore();
      process.env.PATH = originalPath;
      if (ttyDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
      } else {
        delete process.stdin.isTTY;
      }
      restoreAgentLoopHome();
      process.exitCode = 0;
    }
  },
);
