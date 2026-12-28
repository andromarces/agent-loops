import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";
import { main, parseArgs } from "../src/cli.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

const BASE = ["--orchestrator", "codex", "--worker", "claude", "--reviewer", "agy"];
const created = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) {
    await removePath(dir);
  }
});

/** Runs the headless command to an orchestrator abort; returns the recorded task and exit state. */
async function runHeadless(flags, { stdin } = {}) {
  const repo = await createTempRepo();
  created.push(repo);
  const transcriptDir = await mkdtemp(join(tmpdir(), "transcript-"));
  created.push(transcriptDir);
  const transcript = join(transcriptDir, "transcript.json");
  const errors = [];
  const prompts = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((message) => errors.push(String(message)));
  const origExitCode = process.exitCode;
  let calls = 0;
  try {
    await main(
      [...BASE, ...flags, "--cwd", repo, "--transcript", transcript],
      {
        codex: {
          async run(_state, prompt) {
            calls += 1;
            prompts.push(prompt);
            return JSON.stringify({ action: "abort", reason: "done" });
          },
        },
        claude: { run: async () => "worker" },
        agy: { run: async () => "reviewer" },
      },
      { stdin },
    );
    const exitCode = process.exitCode;
    const recorded = await readFile(transcript, "utf8").then(
      (text) => JSON.parse(text).task,
      () => null,
    );
    return { task: recorded, calls, errors: errors.join("\n"), exitCode, prompts };
  } finally {
    process.exitCode = origExitCode;
  }
}

async function taskFile(content) {
  const dir = await mkdtemp(join(tmpdir(), "task-file-"));
  created.push(dir);
  const path = join(dir, "task.md");
  await writeFile(path, content);
  return path;
}

// Usefulness: acceptance (#211) — the file content becomes the task, multi-line and verbatim.
test("--task-file runs with the file content as the task", async () => {
  const path = await taskFile("Line one.\nLine two with 'quotes'.\n");
  const run = await runHeadless(["--task-file", path]);
  expect(run.calls).toBeGreaterThan(0);
  expect(run.task).toBe("Line one.\nLine two with 'quotes'.\n");
});

// Usefulness: acceptance (#211) — `--task-file -` reads the task from stdin, in the space form.
test("--task-file - reads the task from stdin", async () => {
  const run = await runHeadless(["--task-file", "-"], { stdin: async () => "From stdin.\n" });
  expect(run.calls).toBeGreaterThan(0);
  expect(run.task).toBe("From stdin.\n");
});

// Usefulness: acceptance (#211) — a task from two sources fails before any run starts.
test("--task with --task-file fails with a clear error", async () => {
  expect(() => parseArgs([...BASE, "--task", "t", "--task-file", "task.md"])).toThrow(
    "--task and --task-file cannot be combined.",
  );
  expect(() => parseArgs([...BASE, "--task-file", "task.md", "--task", "t"])).toThrow(
    "--task and --task-file cannot be combined.",
  );
});

// Usefulness: acceptance (#211) — the empty-task check applies to the file content, from a file and from stdin.
// Each case builds its own temp repo, so each gets its own timeout.
test.each([
  ["an empty task file", async () => runHeadless(["--task-file", await taskFile("")])],
  [
    "a whitespace-only task file",
    async () => runHeadless(["--task-file", await taskFile(" \n\t\n")]),
  ],
  [
    "whitespace-only stdin",
    async () => runHeadless(["--task-file", "-"], { stdin: async () => "  \n" }),
  ],
])("%s fails with the missing task error", async (_name, run) => {
  const result = await run();
  expect(result.exitCode).toBe(1);
  expect(result.calls).toBe(0);
  expect(result.errors).toContain("Missing required --task.");
});

// Usefulness: an unreadable file reports the path and fails before any run starts.
test("a missing task file fails and names the file", async () => {
  const missing = join(tmpdir(), "task-file-does-not-exist", "task.md");
  const run = await runHeadless(["--task-file", missing]);
  expect(run.exitCode).toBe(1);
  expect(run.calls).toBe(0);
  expect(run.errors).toContain(missing);
});

// Usefulness: acceptance (#211) — help lists the flag.
test("help lists --task-file", async () => {
  const lines = [];
  vi.spyOn(console, "log").mockImplementation((text) => lines.push(String(text)));
  const origExit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  expect(() => parseArgs(["--help"])).toThrow("exit");
  origExit.mockRestore();
  expect(lines.join("\n")).toContain("--task-file <path|->");
});

// Usefulness: acceptance (#490) — a stdin read that throws `null` or a value with a throwing
// `message` getter still ends in the CLI error path, not in a second error from the catch block.
test.each([
  ["null", null, "null"],
  [
    "a throwing message getter",
    {
      get message() {
        throw new Error("getter");
      },
    },
    "[object Object]",
  ],
])("--task-file - reports a stdin failure that throws %s", async (_name, thrown) => {
  const run = await runHeadless(["--task-file", "-"], {
    stdin: async () => {
      throw thrown;
    },
  });
  expect(run.calls).toBe(0);
  expect(run.exitCode).toBe(1);
});

// Usefulness: acceptance (ADR 0391) — operator task inputs over 65,536 bytes refuse before any turn.
test("--task over the limit refuses before any turn, including a multi-byte text", async () => {
  const over = await runHeadless(["--task", "a".repeat(65_537)]);
  expect(over.calls).toBe(0);
  expect(over.exitCode).toBe(1);
  expect(over.errors).toContain("--task");
  expect(over.errors).toContain("65537");
  expect(over.errors).toContain("65536");
  expect(over.errors).not.toContain("aaaa");
  const multibyte = await runHeadless(["--task", "é".repeat(32_769)]);
  expect(multibyte.calls).toBe(0);
  expect(multibyte.errors).toContain("65538");
  expect(multibyte.errors).not.toContain("é");
});

// Usefulness: acceptance (ADR 0391) — a task at exactly 65,536 bytes starts normally.
test("--task at the limit starts normally", async () => {
  const task = "b".repeat(65_536);
  const run = await runHeadless(["--task", task]);
  expect(run.calls).toBeGreaterThan(0);
  expect(run.task).toBe(task);
  expect(run.prompts[0]).toContain(task);
});

// Usefulness: acceptance (ADR 0391) — task-file and stdin inputs refuse over the limit and pass at it.
test("--task-file and stdin refuse 65,537 bytes and start at 65,536 bytes", async () => {
  const overFile = await runHeadless(["--task-file", await taskFile("a".repeat(65_537))]);
  expect(overFile.calls).toBe(0);
  expect(overFile.errors).toContain("--task-file");
  expect(overFile.errors).toContain("65537");
  const atFile = await runHeadless(["--task-file", await taskFile("c".repeat(65_536))]);
  expect(atFile.calls).toBeGreaterThan(0);
  expect(atFile.task).toBe("c".repeat(65_536));
  expect(atFile.prompts[0]).toContain("c".repeat(65_536));
  const overStdin = await runHeadless(["--task-file", "-"], {
    stdin: async () => "d".repeat(65_537),
  });
  expect(overStdin.calls).toBe(0);
  expect(overStdin.errors).toContain("65537");
  const atStdin = await runHeadless(["--task-file", "-"], {
    stdin: async () => "e".repeat(65_536),
  });
  expect(atStdin.calls).toBeGreaterThan(0);
  expect(atStdin.task).toBe("e".repeat(65_536));
  expect(atStdin.prompts[0]).toContain("e".repeat(65_536));
});

async function runWithWorkerNote(note) {
  const repo = await createTempRepo();
  created.push(repo);
  const transcriptDir = await mkdtemp(join(tmpdir(), "transcript-"));
  created.push(transcriptDir);
  const transcript = join(transcriptDir, "transcript.json");
  const errors = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((message) => errors.push(String(message)));
  const origExitCode = process.exitCode;
  let calls = 0;
  const workerPrompts = [];
  const agents = {
    codex: {
      async run() {
        calls += 1;
        return calls === 1
          ? JSON.stringify({ action: "run_worker", prompt: "work" })
          : JSON.stringify({ action: "abort", reason: "done" });
      },
    },
    claude: {
      async run(_state, prompt) {
        workerPrompts.push(prompt);
        return "worker";
      },
    },
    agy: { run: async () => "reviewer" },
  };
  try {
    await main([...BASE, "--task", "t", "--cwd", repo, "--transcript", transcript], agents);
    calls = 0;
    errors.length = 0;
    workerPrompts.length = 0;
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--transcript",
        transcript,
        "--continue-from",
        transcript,
        "--task",
        "t",
        "--worker-note",
        note,
      ],
      agents,
    );
    return { calls, errors: errors.join("\n"), exitCode: process.exitCode, workerPrompts };
  } finally {
    process.exitCode = origExitCode;
  }
}

// Usefulness: acceptance (ADR 0391) — worker-note refuses 65,537 bytes and starts at 65,536 bytes.
test("--worker-note refuses over the limit and continues at the limit", async () => {
  const over = await runWithWorkerNote("n".repeat(65_537));
  expect(over.calls).toBe(0);
  expect(over.errors).toContain("--worker-note");
  expect(over.errors).toContain("65537");
  const note = "m".repeat(65_536);
  const at = await runWithWorkerNote(note);
  expect(at.calls).toBeGreaterThan(0);
  expect(at.workerPrompts).toHaveLength(1);
  expect(at.workerPrompts[0]).toContain(note);
});
