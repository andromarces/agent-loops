import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, vi } from "vite-plus/test";

// Counts the sleep-helper starts of the in-process role calls.
const sleepHelpers = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/lib/sleep-assertion.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    holdSleepAssertion: () => {
      sleepHelpers.calls += 1;
      return null;
    },
  };
});

// Answers `git` from memory for the tests that switch it on (see
// `withContinueRepo`); every other test, and every other command, reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { execa } from "execa";
import { main } from "../src/cli.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { printHelp } from "../src/help.mjs";
import { setLogsToStderr } from "../src/lib/log.mjs";
import { parseRoleArgs } from "../src/role/index.mjs";
import { removePath } from "./fs-helpers.mjs";
import {
  cleanRepoGit,
  createCleanRepoDir,
  createTempRepo,
  createWithContinueRepo,
  untrackedFilesGit,
} from "./git-helpers.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { processExists } from "./process-helpers.mjs";
import { within } from "./wait-helpers.mjs";

// Every case starts with a fresh double, also after a case that fails before its cleanup.
afterEach(() => {
  gitDouble.answer = null;
});

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const BASE = ["--orchestrator", "codex", "--worker", "claude", "--reviewer", "agy", "--task", "t"];

// Usefulness: verifies non-Git --cwd exits 1 before any spawn and writes transcript if requested.
test("non-Git cwd exits 1 before spawn and records transcript", async () => {
  const nonRepo = await mkdtemp(join(tmpdir(), "non-repo-"));
  const transcriptPath = join(nonRepo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    await main([
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--task",
      "some task",
      "--cwd",
      nonRepo,
      "--transcript",
      transcriptPath,
    ]);

    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("--cwd must be inside a Git work tree"),
    );

    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(1);
    expect(transcript.error).toContain("--cwd must be inside a Git work tree");
  } finally {
    process.exitCode = origExitCode;
    errorSpy.mockRestore();
    await removePath(nonRepo);
  }
});

// Usefulness: verifies successful finish run writes transcript with exitCode 0.
test("successful finish run writes transcript with exitCode 0", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const fakeAgents = {
      codex: {
        async run() {
          return JSON.stringify({
            action: "finish",
            summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
          });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run() {
          return "reviewer ok";
        },
      },
    };

    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "done task",
        "--cwd",
        repo,
        "--transcript",
        transcriptPath,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(0);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(0);
    expect(transcript.error).toBeNull();
    // One orchestrator CLI call, its validated finish action, then the gate record (#393).
    expect(transcript.events.map((event) => event.type)).toEqual(["invocation", "action", "gate"]);
  });
});

// Usefulness: a worker timeout switch writes the changed transcript before the IPC report, also
// when the transcript is inside the work tree, and a continuation receives the pending timeout note.
test("a worker timeout switch writes the transcript before the report and continues with the note", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const continuedPath = `${repo}-continued.json`;
    const timeoutNote =
      "The work tree can hold uncommitted edits from the timed-out turns. Read `git status` and `git diff` first, and keep and finish them.";
    const seen = [];
    const sendWorkerTimeoutReport = (report) => {
      const transcript = JSON.parse(readFileSync(transcriptPath, "utf8"));
      seen.push({ report, transcript });
    };
    try {
      let orchestratorCalls = 0;
      const firstAgents = {
        codex: {
          async run() {
            orchestratorCalls += 1;
            if (orchestratorCalls <= 2) {
              return JSON.stringify({
                action: "run_worker",
                prompt: `Worker turn ${orchestratorCalls}`,
              });
            }
            return JSON.stringify({ action: "abort", reason: "stop after the report" });
          },
        },
        claude: {
          async run() {
            throw new ExecError("timeout", { timedOut: true });
          },
        },
        agy: {
          async run() {
            return "reviewer ok";
          },
        },
      };
      await main(
        [
          "--orchestrator",
          "codex",
          "--worker",
          "claude",
          "--reviewer",
          "agy",
          "--task",
          "Timeout task",
          "--cwd",
          repo,
          "--transcript",
          transcriptPath,
          "--worker-model",
          "primary",
          "--fallback-worker-model",
          "fallback",
          "--max-steps",
          "5",
        ],
        firstAgents,
        { sendWorkerTimeoutReport },
      );
      expect(process.exitCode).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0].report).toEqual({
        count: 2,
        fallbackWorkerModel: "fallback",
      });
      const saved = seen[0].transcript;
      expect(saved.roles.worker).toMatchObject({
        model: "fallback",
        sessionId: null,
        timeoutWorkerNotePending: true,
        sessionPromptBytes: 0,
      });
      expect(saved.modelChanges).toEqual([
        { role: "worker", from: "primary", to: "fallback", at: expect.any(String) },
      ]);
      const savedWorkerResults = saved.events.filter(
        (event) => event.type === "result" && event.role === "worker",
      );
      expect(savedWorkerResults).toHaveLength(2);
      expect(savedWorkerResults.at(-1).result.timedOut).toBe(true);

      let continuationCalls = 0;
      let continuedWorkerPrompt = null;
      const secondAgents = {
        codex: {
          async run() {
            continuationCalls += 1;
            if (continuationCalls === 1) {
              return JSON.stringify({
                action: "run_worker",
                prompt: "Finish the work after the switch.",
              });
            }
            return JSON.stringify({
              action: "finish",
              summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
            });
          },
        },
        claude: {
          async run(state, prompt) {
            continuedWorkerPrompt = prompt;
            state.sessionId ??= "continued-worker-session";
            return "Conclusion: done\nWhy: ok\nBlockers: none";
          },
        },
        agy: {
          async run() {
            return "reviewer ok";
          },
        },
      };
      await main(
        [
          "--orchestrator",
          "codex",
          "--worker",
          "claude",
          "--reviewer",
          "agy",
          "--task",
          "Timeout task",
          "--cwd",
          repo,
          "--continue-from",
          transcriptPath,
          "--transcript",
          continuedPath,
          "--worker-model",
          "fallback",
          "--max-steps",
          "5",
        ],
        secondAgents,
      );
      expect(process.exitCode).toBe(0);
      expect(continuedWorkerPrompt).toContain(timeoutNote);
      expect(continuedWorkerPrompt.split(timeoutNote)).toHaveLength(2);
      const continued = JSON.parse(await readFile(continuedPath, "utf8"));
      expect(continued.roles.worker.model).toBe("fallback");
      expect(continued.roles.worker.timeoutWorkerNotePending).toBeUndefined();
      await removePath(continuedPath);
    } finally {
      await removePath(continuedPath);
    }
  });
});

// Usefulness: verifies the `--cwd` guard does not refuse a Git work tree whose
// path contains spaces, which would otherwise block every headless run in such a
// work tree (issue #413).
test("a Git work tree whose path contains spaces is not refused", async () => {
  const parent = await mkdtemp(join(tmpdir(), "cli spaced parent-"));
  const source = await createTempRepo();
  const repo = join(parent, "my work tree");
  await rename(source, repo);
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const agents = {
    codex: {
      async run() {
        return JSON.stringify({
          action: "finish",
          summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
        });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents);

    expect(process.exitCode).toBe(0);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(0);
    expect(transcript.error).toBeNull();
  } finally {
    process.exitCode = origExitCode;
    await removePath(parent);
  }
});

// Usefulness: verifies a run with no --mode writes the pre-flag transcript shape plus the run
// warning fields. The comparison is the recorded file. The file holds the same top-level keys, with
// `warnings` and `warningsOverflow`. It also holds the same option keys and the same event list. The
// run without the flag wrote that shape before it (issue #337). A transcript inside the work tree
// also holds `runNonce`, and nothing else is added (ADR 0027), so the test runs once for each
// location.
test.each([
  { where: "outside the work tree", inTree: false, added: [] },
  { where: "inside the work tree", inTree: true, added: ["runNonce"] },
])("a mode-free run writes the pre-flag transcript shape $where", async ({ inTree, added }) => {
  const runOnce = async (extra) => {
    // The case reads the transcript shape, not a Git result, so `cleanRepoGit` answers the
    // snapshot reads and no `git` process runs.
    const repo = await createCleanRepoDir();
    gitDouble.answer = cleanRepoGit;
    const transcriptPath = inTree ? join(repo, "transcript.json") : `${repo}-transcript.json`;
    const origExitCode = process.exitCode;
    const agents = {
      codex: {
        async run() {
          return JSON.stringify({
            action: "finish",
            summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
          });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run() {
          return "reviewer ok";
        },
      },
    };
    try {
      await main([...BASE, ...extra, "--cwd", repo, "--transcript", transcriptPath], agents);
      return JSON.parse(await readFile(transcriptPath, "utf8"));
    } finally {
      process.exitCode = origExitCode;
      await removePath(repo);
      await removePath(transcriptPath);
    }
  };

  const modeFree = await runOnce([]);
  // A mode-free run wrote these keys, and no more, before the flag existed, for a run that names no mode.
  expect(Object.keys(modeFree).sort()).toEqual(
    [
      "cwd",
      "error",
      "events",
      "exitCode",
      "options",
      "roles",
      "task",
      "warnings",
      "warningsOverflow",
      ...added,
    ].sort(),
  );
  if (inTree) expect(modeFree.runNonce).toMatch(/^[0-9a-f-]{36}$/);
  expect(Object.keys(modeFree.options).sort()).toEqual(
    [
      "contextLimit",
      "maxSteps",
      "pr",
      "reportFormat",
      "requireAccept",
      "requireCi",
      "timeout",
    ].sort(),
  );
  expect(modeFree.options.reportFormat).toBe("json");
  expect(modeFree.events.map((event) => event.type)).toEqual(["invocation", "action", "gate"]);

  // A run that names a mode records it, and its other fields are unchanged.
  const withMode = await runOnce(["--mode", "review-first"]);
  expect(withMode.options.mode).toBe("review-first");
  expect(Object.keys(withMode).sort()).toEqual(Object.keys(modeFree).sort());
  expect(Object.keys(withMode.options).sort()).toEqual(
    [...Object.keys(modeFree.options), "mode"].sort(),
  );
  expect(withMode.events.map((event) => event.type)).toEqual(
    modeFree.events.map((event) => event.type),
  );
});

// Usefulness: verifies step limit reached writes transcript with exitCode 2.
test("step limit run writes transcript with exitCode 2", async () => {
  const repo = await createTempRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const fakeAgents = {
    codex: {
      async run() {
        return JSON.stringify({
          action: "run_worker",
          prompt: "keep working",
        });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "infinite task",
        "--cwd",
        repo,
        "--max-steps",
        "1",
        "--transcript",
        transcriptPath,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(2);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(2);
    expect(transcript.error).toContain("Step limit reached");
  } finally {
    process.exitCode = origExitCode;
    errorSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies orchestrator failure writes transcript with exitCode 1.
test("orchestrator failure writes transcript with exitCode 1", async () => {
  const repo = await createTempRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const fakeAgents = {
    codex: {
      async run() {
        throw new Error("fatal model crash");
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "task",
        "--cwd",
        repo,
        "--transcript",
        transcriptPath,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(1);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(1);
    expect(transcript.error).toContain("fatal model crash");
  } finally {
    process.exitCode = origExitCode;
    errorSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: acceptance (#537) — a falsy value thrown by the orchestrator still fails the run with
// a non-null transcript error and a visible non-empty stderr error line, so a failed run never reads as error-free.
test.each([
  [null, "null"],
  [undefined, "undefined"],
  [0, "0"],
  [false, "false"],
  ["", "Run failed with an empty error message."],
  [new Error(""), "Run failed with an empty error message."],
])(
  "orchestrator that throws %j records a transcript error and prints an error line",
  async (thrown, expectedText) => {
    // The directory is not a repository, so `cleanRepoGit` answers the reads and no process runs.
    const repo = await createCleanRepoDir();
    gitDouble.answer = cleanRepoGit;
    const transcriptPath = join(repo, "transcript.json");
    const origExitCode = process.exitCode;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fakeAgents = {
      codex: {
        async run() {
          throw thrown;
        },
      },
      claude: { async run() {} },
      agy: { async run() {} },
    };

    try {
      await main(
        [
          "--orchestrator",
          "codex",
          "--worker",
          "claude",
          "--reviewer",
          "agy",
          "--task",
          "task",
          "--cwd",
          repo,
          "--transcript",
          transcriptPath,
        ],
        fakeAgents,
      );

      expect(process.exitCode).toBe(1);
      const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
      expect(transcript.exitCode).toBe(1);
      expect(transcript.error).toBe(expectedText);
      expect(errorSpy).toHaveBeenLastCalledWith(`\n${expectedText}`);
    } finally {
      process.exitCode = origExitCode;
      errorSpy.mockRestore();
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: acceptance (#523) — a thrown value whose `isCanceled` getter throws still reaches
// the generic failure path (exit 1) instead of hiding the original failure.
test("headless run survives a thrown value with a throwing isCanceled getter", async () => {
  const repo = await createTempRepo();
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const thrown = {
    message: "original failure",
    get isCanceled() {
      throw new Error("getter");
    },
  };
  const fakeAgents = {
    codex: {
      async run() {
        throw thrown;
      },
    },
    claude: { async run() {} },
    agy: { async run() {} },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "task",
        "--cwd",
        repo,
      ],
      fakeAgents,
    );
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.map((call) => call.join(" ")).join("\n")).toContain(
      "original failure",
    );
  } finally {
    process.exitCode = origExitCode;
    errorSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies a finish that reports an unresolved PR-head compare exits
// 4 and still prints the recorded summary, so an exit-code-only consumer tells
// it apart from the exit-0 verified finish (issue #279).
test("finish with unresolvedCompare exits 4 and keeps the summary", async () => {
  const repo = await createTempRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

  const fakeAgents = {
    codex: {
      async run() {
        return JSON.stringify({
          action: "finish",
          summary: {
            changed: "a",
            verified: "not verified",
            deferred: "c",
            notDone: "d",
            open: "e",
          },
          unresolvedCompare: true,
        });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "task",
        "--cwd",
        repo,
        "--transcript",
        transcriptPath,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(4);
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("===== SUMMARY =====");
    expect(printed).toContain("Not done: d");
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.exitCode).toBe(4);
    expect(transcript.error).toBeNull();
  } finally {
    process.exitCode = origExitCode;
    logSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies a review-only finish without the marker keeps exit 0 and
// its summary, so the new code fires on the marker alone (issue #279).
test("review-only finish without unresolvedCompare keeps exit 0", async () => {
  const repo = await createTempRepo();
  const origExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const orchReplies = [
    JSON.stringify({ action: "run_reviewer", prompt: "review" }),
    JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    }),
  ];

  const fakeAgents = {
    codex: {
      async run() {
        return orchReplies.shift();
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "task",
        "--cwd",
        repo,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(0);
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("===== SUMMARY =====");
    expect(printed).toContain("Verified: b");
  } finally {
    process.exitCode = origExitCode;
    logSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies the headless SUMMARY block prints the optional notes line.
test("a headless finish prints Notes in its SUMMARY block", async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  const origExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const fakeAgents = {
    codex: {
      async run() {
        return JSON.stringify({
          action: "finish",
          summary: {
            changed: "a",
            verified: "b",
            deferred: "c",
            notDone: "d",
            open: "e",
            notes: "a later check",
          },
        });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run() {
        return "reviewer ok";
      },
    },
  };

  try {
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "task",
        "--cwd",
        repo,
      ],
      fakeAgents,
    );

    expect(process.exitCode).toBe(0);
    const printed = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("Notes: a later check");
  } finally {
    process.exitCode = origExitCode;
    gitDouble.answer = null;
    logSpy.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies --version and -V print the package.json version without an exit error.
test.each(["--version", "-V"])("%s prints the package version", async (flag) => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = undefined;
  try {
    await main([flag]);
    expect(log.mock.calls).toEqual([[version]]);
    expect(process.exitCode).toBeUndefined();
  } finally {
    log.mockRestore();
  }
});

// Usefulness: verifies the CLI entry point prints --help to the real stdout and exits 0, so a
// spawn of the installed binary shows its flags. The help text itself is checked in process below.
// Process: one real entry-point run reads the stdout and the exit code of a separate CLI.
test("--help lists --version and role --help", async () => {
  const result = await execa(process.execPath, [CLI, "--help"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("-V, --version");
  expect(result.stdout).toContain("agent-loop role --help");
});

// Usefulness: verifies the --pr help states when the earlier required-check read happened (#1097), so
// a reader does not take a continuation as the run that made the read.
test("--help states where the required-check read of a restored PR happened", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    printHelp();
    const text = log.mock.calls
      .map((call) => call.join(" "))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(text).toContain(
      "before it declares a PR that a worker turn opened. It retries a server error (HTTP 500, 502, 503, 504) or transport failure inside that read's bound, and returns at that bound plus one child-exit grace; a retry child still exiting there settles in the background. It leaves the run undeclared",
    );
    expect(text).toContain(
      "the earlier run read at its own --pr start, or before it declared the PR",
    );
  } finally {
    log.mockRestore();
  }
});

// Usefulness: verifies `role --help` and `role -h` print usage, and the run leaves the exit code
// clean. The help text comes from the in-process command, so no process starts per alias.
test.each(["--help", "-h"])("role %s prints usage and exits 0", async (flag) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(["role", flag]);
    expect(process.exitCode).toBeUndefined();
    expect(log.mock.calls.map((call) => call.join(" ")).join("\n")).toMatch(
      /^Usage: agent-loop role/,
    );
  } finally {
    process.exitCode = origExitCode;
    setLogsToStderr(false);
    log.mockRestore();
  }
});

// Usefulness: verifies a help flag after an operation parses, and an inline value is rejected.
test("role help parses after an operation and rejects an inline value", () => {
  expect(parseRoleArgs(["finish", "-h"]).help).toBe(true);
  expect(() => parseRoleArgs(["--help=1"])).toThrow("--help does not take a value.");
});

// Usefulness: checks only role dispatch (named or default) and wait-checks start the sleep helper,
// while every short role operation and --help starts none (issue #2401).
test("only role dispatch and wait-checks start the sleep helper", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "role-sleep-operations-"));
  const runsRoot = join(scratch, "runs");
  const previousRunsRoot = process.env.AGENT_LOOP_RUNS_ROOT;
  const previousExitCode = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
    if (typeof callback === "function") callback();
    return true;
  });
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    const cases = [
      [["role"], 1],
      [["role", "dispatch"], 1],
      [["role", "wait-checks"], 1],
      [["role", "finish"], 0],
      [["role", "abort"], 0],
      [["role", "extend"], 0],
      [["role", "declare-pr"], 0],
      [["role", "refresh-local"], 0],
      [["role", "set-model"], 0],
      [["role", "overlap"], 0],
      [["role", "remove-state", "--cwd", scratch], 0],
      [["role", "--help"], 0],
      [["role", "dispatch", "--help"], 0],
    ];
    for (const [argv, expected] of cases) {
      sleepHelpers.calls = 0;
      await main(argv, {}, { holdSleep: true });
      expect(sleepHelpers.calls, argv.join(" ")).toBe(expected);
    }
  } finally {
    write.mockRestore();
    log.mockRestore();
    error.mockRestore();
    process.exitCode = previousExitCode;
    setLogsToStderr(false);
    if (previousRunsRoot === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previousRunsRoot;
    await removePath(scratch);
  }
});

// Usefulness: verifies an entry-point role dispatch holds one sleep helper during the turn and releases it at exit.
// Windows uses the PowerShell helper form, so this POSIX helper test skips there.
// Process: the entry-point guard needs one real CLI process, so this test spawns one.
test.skipIf(process.platform === "win32")(
  "an entry-point role dispatch holds the sleep assertion once and releases it with the process",
  async () => {
    const repo = await createTempRepo();
    const scratch = await mkdtemp(join(tmpdir(), "role-sleep-assertion-"));
    const bin = await mkdtemp(join(tmpdir(), "role-sleep-bin-"));
    const marker = join(scratch, "sleep-helper.log");
    const startedFile = join(scratch, "worker.started");
    const releaseFile = join(scratch, "worker.release");
    const promptFile = join(scratch, "prompt.txt");
    const runsRoot = join(scratch, "runs");
    let child;
    let helperPid = null;
    let workerPid = null;
    try {
      await writeFile(promptFile, "work it", "utf8");
      const helper = `#!/bin/sh
printf '%s|%s\n' "$$" "$*" >> ${JSON.stringify(marker)}
last=""
for arg in "$@"; do last="$arg"; done
while kill -0 "$last" 2>/dev/null; do sleep 0.1; done
exit 0
`;
      for (const name of ["caffeinate", "systemd-inhibit"]) {
        await writeFile(join(bin, name), helper, { mode: 0o755 });
      }
      const claudeScript = join(bin, "fake-claude.cjs");
      const reply =
        "```agent-loop-report\n" +
        JSON.stringify({ conclusion: "done", why: "tests pass", blockers: "none" }) +
        "\n```";
      await writeFile(
        claudeScript,
        [
          'const fs = require("node:fs");',
          "const args = process.argv.slice(2);",
          'const index = args.indexOf("--session-id");',
          'const session = index >= 0 ? args[index + 1] : "11111111-1111-4111-8111-111111111111";',
          `const started = ${JSON.stringify(startedFile)};`,
          `const release = ${JSON.stringify(releaseFile)};`,
          'let input = "";',
          'process.stdin.on("data", (chunk) => { input += chunk; });',
          'process.stdin.on("end", () => {',
          "  fs.writeFileSync(started, String(process.pid));",
          "  const deadline = Date.now() + 30000;",
          "  const timer = setInterval(() => {",
          "    if (fs.existsSync(release)) {",
          "      clearInterval(timer);",
          `      process.stdout.write(JSON.stringify({ session_id: session, result: ${JSON.stringify(reply)} }));`,
          "    } else if (Date.now() >= deadline) {",
          "      clearInterval(timer);",
          "      process.exit(1);",
          "    }",
          "  }, 50);",
          "});",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(bin, "claude"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(claudeScript)} "$@"\n`,
        { mode: 0o755 },
      );
      child = spawn(
        process.execPath,
        [
          CLI,
          "role",
          "dispatch",
          "--role",
          "worker",
          "--cwd",
          repo,
          "--task",
          "Fix the flaky test.",
          "--mode",
          "work-first",
          "--parent-session",
          "parent-sess-1",
          "--worker",
          "claude",
          "--reviewer",
          "agy",
          "--report-format",
          "json",
          "--prompt-file",
          promptFile,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            AGENT_LOOP_RUNS_ROOT: runsRoot,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const exited = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      await vi.waitFor(
        async () => {
          const pid = Number(await readFile(startedFile, "utf8").catch(() => ""));
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 20_000, interval: 50 },
      );
      workerPid = Number(await readFile(startedFile, "utf8"));
      expect(processExists(workerPid)).toBe(true);
      await vi.waitFor(
        async () => {
          const lines = (await readFile(marker, "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean);
          expect(lines).toHaveLength(1);
        },
        { timeout: 5000, interval: 100 },
      );
      const lines = (await readFile(marker, "utf8")).split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      const [pidText, helperArgs] = lines[0].split("|");
      helperPid = Number(pidText);
      expect(helperPid).toBeGreaterThan(0);
      expect(processExists(helperPid)).toBe(true);
      if (process.platform === "darwin") {
        expect(helperArgs).toBe(`-i -w ${child.pid}`);
      } else {
        expect(helperArgs).toContain("--what=idle:sleep");
        expect(helperArgs.trim().split(" ").at(-1)).toBe(String(child.pid));
      }
      await writeFile(releaseFile, "release", "utf8");
      const { code, signal } = await within(exited, 30_000, "The role dispatch exit");
      expect({ code, signal }).toEqual({ code: 0, signal: null });
      expect(JSON.parse(stdout.trim())).toMatchObject({ status: "ok" });
      await vi.waitFor(() => expect(processExists(helperPid)).toBe(false), {
        timeout: 5000,
        interval: 100,
      });
      const after = (await readFile(marker, "utf8")).split("\n").filter(Boolean);
      expect(after).toHaveLength(1);
      expect(stderr).not.toContain("sleep assertion");
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      const startedPid = Number(await readFile(startedFile, "utf8").catch(() => ""));
      const worker = workerPid ?? (startedPid > 0 ? startedPid : null);
      if (worker !== null && processExists(worker)) {
        try {
          process.kill(worker, "SIGKILL");
        } catch {
          // The worker ended between the check and the signal.
        }
      }
      if (helperPid !== null && processExists(helperPid)) {
        try {
          process.kill(helperPid, "SIGKILL");
        } catch {
          // The helper ended between the check and the signal.
        }
      }
      const recorded = await readFile(marker, "utf8").catch(() => "");
      for (const line of recorded.split("\n").filter(Boolean)) {
        const pid = Number(line.split("|")[0]);
        if (pid > 0 && processExists(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The helper ended between the check and the signal.
          }
        }
      }
      await removePath(repo);
      await removePath(scratch);
      await removePath(bin);
    }
  },
  60_000,
);

const withContinueRepo = createWithContinueRepo(gitDouble);

// Usefulness: verifies the headless transcript keeps the --test-cmd result and its work
// tree compare when the run ends on a fatal error, here a reviewer mutation, so the
// evidence the runtime read survives the exit 1 (issue #420 review of aa0b25e).
test("a fatal run keeps the test command result in the transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    gitDouble.answer = untrackedFilesGit;
    const agents = {
      codex: {
        async run() {
          return JSON.stringify({ action: "run_reviewer", prompt: "review" });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run(_state, _prompt, options) {
          await writeFile(join(options.cwd, "by-reviewer.txt"), "x");
          return "reviewer ok";
        },
      },
    };
    await main(
      [
        ...BASE,
        "--test-cmd",
        `node -e "require('fs').writeFileSync('generated.txt', 'x'); console.log('9 passed')"`,
        "--cwd",
        repo,
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(1);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.error).toContain("Mutation detected during reviewer turn");
    const evidence = transcript.events.find((e) => e.type === "test-run");
    expect(evidence.testRun).toMatchObject({
      status: "pass",
      workTreeChanged: true,
      changedPaths: ["generated.txt"],
    });
  });
});

// Usefulness: verifies a headless run that ends on a fatal error reports the command
// result and its work tree compare on stderr when no --transcript is given, so the
// parent that reads only the exit report still gets the evidence the runtime read
// (issue #420 review of 9ec667e).
test("a fatal run reports the test command result on stderr without a transcript", async () => {
  const repo = await createTempRepo();
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const agents = {
    codex: {
      async run() {
        return JSON.stringify({ action: "run_reviewer", prompt: "review" });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run(_state, _prompt, options) {
        await writeFile(join(options.cwd, "by-reviewer.txt"), "x");
        return "reviewer ok";
      },
    },
  };
  try {
    await main(
      [
        ...BASE,
        "--test-cmd",
        `node -e "require('fs').writeFileSync('generated.txt', 'x'); console.log(['9', 'passed'].join(' '))"`,
        "--cwd",
        repo,
      ],
      agents,
    );
    expect(process.exitCode).toBe(1);
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(report).toContain("Mutation detected during reviewer turn");
    expect(report).toContain("Test command result");
    expect(report).toContain("console.log");
    expect(report).not.toContain("9 passed");
    expect(report).toContain("generated.txt");
  } finally {
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies a fatal run with no --test-cmd prints no test report, so the
// error report keeps its earlier shape when the flag is absent (issue #420).
test("a fatal run without a test command prints no test report", async () => {
  const repo = await createTempRepo();
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const agents = {
    codex: {
      async run() {
        return JSON.stringify({ action: "run_reviewer", prompt: "review" });
      },
    },
    claude: {
      async run() {
        return "worker ok";
      },
    },
    agy: {
      async run(_state, _prompt, options) {
        await writeFile(join(options.cwd, "by-reviewer.txt"), "x");
        return "reviewer ok";
      },
    },
  };
  try {
    await main([...BASE, "--cwd", repo], agents);
    expect(process.exitCode).toBe(1);
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(report).not.toContain("Test command result");
  } finally {
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a cut mutation message keeps full paths in the transcript.
test("a mutation over 20 paths keeps full paths in the headless transcript", async () => {
  const secret = "T".repeat(40);
  process.env.AGENT_LOOP_TEST_SECRET_VALUE = secret;
  try {
    await withContinueRepo(async (repo, transcriptPath) => {
      gitDouble.answer = untrackedFilesGit;
      const agents = {
        codex: {
          async run() {
            return JSON.stringify({ action: "run_reviewer", prompt: "review" });
          },
        },
        claude: {
          async run() {
            return "worker ok";
          },
        },
        agy: {
          async run(_state, _prompt, options) {
            for (let index = 0; index < 20; index += 1) {
              await writeFile(join(options.cwd, `m${String(index).padStart(2, "0")}.txt`), "x\n");
            }
            await writeFile(join(options.cwd, `m20-${secret}.txt`), "x\n");
            return "reviewer ok";
          },
        },
      };
      await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents);
      expect(process.exitCode).toBe(1);
      const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
      expect(transcript.error).toContain("21 paths total");
      expect(transcript.error).not.toContain("m20-");
      expect(transcript.errorPaths).toHaveLength(21);
      expect(transcript.errorPaths.at(-1)).toBe("m20-[redacted:AGENT_LOOP_TEST_SECRET_VALUE].txt");
      expect(JSON.stringify(transcript)).not.toContain(secret);
    });
  } finally {
    delete process.env.AGENT_LOOP_TEST_SECRET_VALUE;
  }
});

// Usefulness: acceptance (ADR 0391) — a short mutation list leaves the transcript without errorPaths.
test("a short mutation list adds no errorPaths to the transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    gitDouble.answer = untrackedFilesGit;
    const agents = {
      codex: {
        async run() {
          return JSON.stringify({ action: "run_reviewer", prompt: "review" });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run(_state, _prompt, options) {
          await writeFile(join(options.cwd, "short.txt"), "x\n");
          return "reviewer ok";
        },
      },
    };
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents);
    expect(process.exitCode).toBe(1);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript).not.toHaveProperty("errorPaths");
    expect(transcript.error).toContain("short.txt");
  });
});

// Usefulness: acceptance (ADR 0391) — a continuation on the same transcript clears earlier errorPaths.
test("a continuation with the same transcript does not keep earlier errorPaths", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    gitDouble.answer = untrackedFilesGit;
    const mutating = {
      codex: {
        async run() {
          return JSON.stringify({ action: "run_reviewer", prompt: "review" });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run(_state, _prompt, options) {
          for (let index = 0; index < 20; index += 1) {
            await writeFile(join(options.cwd, `p${String(index).padStart(2, "0")}.txt`), "x\n");
          }
          await writeFile(join(options.cwd, "p20.txt"), "x\n");
          return "reviewer ok";
        },
      },
    };
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], mutating);
    expect(process.exitCode).toBe(1);
    const first = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(first.errorPaths).toHaveLength(21);

    const finishing = {
      codex: {
        async run() {
          return JSON.stringify({
            action: "finish",
            summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
          });
        },
      },
      claude: {
        async run() {
          return "worker ok";
        },
      },
      agy: {
        async run() {
          return "reviewer ok";
        },
      },
    };
    await main(
      [...BASE, "--cwd", repo, "--continue-from", transcriptPath, "--transcript", transcriptPath],
      finishing,
    );
    expect(process.exitCode).toBe(0);
    const second = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(second).not.toHaveProperty("errorPaths");
    expect(second.error).toBeNull();
  });
});
