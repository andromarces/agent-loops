import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { expect, onTestFinished, test, vi } from "vite-plus/test";

// Only the shell of a setup-step case below is a double. Every other call reaches the real execa.
const setupChild = vi.hoisted(() => ({ spawn: null }));
vi.mock("execa", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execa: (file, args, options) =>
      setupChild.spawn ? setupChild.spawn(options) : actual.execa(file, args, options),
  };
});
vi.mock("../../src/lib/windows-turn-end.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  endWindowsTurn: vi.fn(),
}));

import { parseArgs } from "../../src/cli.mjs";
import { ROLE_KINDS, roleState } from "../../src/lib/args.mjs";
import {
  readContinuation,
  restoreSessions,
  verifyResolvedModels,
} from "../../src/lib/continuation.mjs";
import {
  TASK_ARGUMENT_FILE_BYTES,
  childArguments,
  compareHeadFallback,
  runSetup,
  spawnHeadless,
} from "../../src/batch/worker.mjs";
import { batchPaths, writeBatchTaskFile } from "../../src/batch/store.mjs";
import { TAIL_CHARS } from "../../src/lib/test-cmd.mjs";
import { endWindowsTurn } from "../../src/lib/windows-turn-end.mjs";
import { parseWorkerTimeoutReport } from "../../src/lib/worker-timeout-report.mjs";
import { removePath } from "../fs-helpers.mjs";

// A test never shows a desktop notification.
const noNotify = async () => ({ spawned: false, ok: true });

const prepared = {
  roles: {
    orchestrator: { kind: "codex", model: null, effort: null },
    worker: { kind: "claude", model: null, effort: null },
    reviewer: { kind: "agy", model: null, effort: null },
  },
  testCmd: null,
  testCmdTimeout: null,
  timeout: 60,
  reviewerSandbox: null,
};

function argsFor(loop, resume = { continueFrom: null, pr: null }) {
  return childArguments({
    prepared,
    loop: { remainingSteps: 5, ...loop },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume,
  });
}

// Usefulness: verifies a caller other than the pre-declare read keeps its one read on a 5xx, so the
// retry belongs only to the worker-opened PR declaration and the interactive declaration paths.
test("the compare-head fallback reads the rulesets once on a 5xx", async () => {
  let repoViews = 0;
  const gh = async (args) => {
    if (args[0] === "repo" && args[1] === "view") {
      repoViews += 1;
      return {
        status: 1,
        stdout: "",
        stderr: "HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)",
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: "1".repeat(40),
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          potentialMergeCommit: null,
          state: "OPEN",
        }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: "unmatched" };
  };

  expect(await compareHeadFallback({ pr: 42, mode: "work-first", cwd: ".", gh })).toBeNull();
  expect(repoViews).toBe(1);
});

// Usefulness: a review-only item never receives the gate flags that its mode refuses.
test("a review-only child gets no require-accept, pr, or require-ci", () => {
  const args = argsFor({
    kind: "pr",
    issue: "pr-7",
    number: 7,
    mode: "review-only",
    pr: 7,
    head: "a",
  });
  expect(args).toContain("--mode");
  expect(args[args.indexOf("--mode") + 1]).toBe("review-only");
  expect(args).not.toContain("--require-accept");
  expect(args).not.toContain("--pr");
  expect(args).not.toContain("--require-ci");
});

// Usefulness: a pull request review-first loop is gated on its own head.
test("a pull request review-first child gets its pr, require-ci, and mode", () => {
  const args = argsFor({
    kind: "pr",
    issue: "pr-7",
    number: 7,
    mode: "review-first",
    pr: 7,
    head: "a",
  });
  expect(args[args.indexOf("--mode") + 1]).toBe("review-first");
  expect(args[args.indexOf("--pr") + 1]).toBe("7");
  expect(args[args.indexOf("--require-ci") + 1]).toBe("7");
  expect(args).toContain("--require-accept");
});

// Usefulness: verifies a batch loop passes the same --mode on its first launch and on a resume,
// so a continuation never meets a changed-mode refusal, for every item kind and mode.
test("a batch child passes the same mode on launch and resume", () => {
  const modeOf = (args) => (args.includes("--mode") ? args[args.indexOf("--mode") + 1] : null);
  for (const kind of ["issue", "pr", "task"]) {
    for (const mode of ["work-first", "review-first", "review-only"]) {
      const loop = {
        kind,
        issue: kind === "pr" ? "pr-7" : "1",
        number: 7,
        mode,
        task: "Work",
        pr: 7,
      };
      const launched = argsFor(loop, { continueFrom: null, pr: null });
      const resumed = argsFor(loop, { continueFrom: "run.json", pr: null });
      expect(modeOf(resumed), kind + " " + mode).toBe(modeOf(launched));
      expect(() => parseArgs(resumed), kind + " " + mode).not.toThrow();
      expect(parseArgs(resumed).mode, kind + " " + mode).toBe(modeOf(launched));
    }
  }
});
// Usefulness: the real headless child writes its output to the log file (the one end-to-end run of this entry point).
test("the real headless child writes its output to the log file", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-spawn-"));
  const logPath = join(root, "child.log");
  try {
    await writeFile(logPath, "batch-spawn-earlier\n");
    const child = await spawnHeadless({ args: ["--help"], cwd: root, logPath });
    const { exitCode } = await child.done;
    expect(exitCode).toBe(0);
    const log = await readFile(logPath, "utf8");
    expect(log).toContain("batch-spawn-earlier\n");
    expect(log).toContain("Usage:");
  } finally {
    await removePath(root);
  }
});

// Usefulness: an interrupted setup stops promptly and runs no child.
test("an aborted setup returns without waiting for the timeout", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const run = runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    signal: controller.signal,
    deps: {
      notifier: noNotify,
      execBounded: async (file, args, options) => {
        await new Promise((resolve) => {
          options.signal.addEventListener("abort", resolve, { once: true });
        });
        return { exitCode: 130 };
      },
    },
  });
  setTimeout(() => controller.abort(), 20);
  const result = await run;
  expect(result.ok).toBe(false);
  expect(Date.now() - started).toBeLessThan(2000);
});

// Usefulness: a failed setup names its exit code and the bounded, redacted stderr tail, so the owner
// can tell a missing tool from a failed install without rerunning the command (issue 2164).
test("a failed setup records the exit code and a redacted stderr tail", async () => {
  const name = "BATCH_SETUP_TEST_TOKEN";
  process.env[name] = "batch-setup-secret-1234";
  try {
    const result = await runSetup({
      command: "setup",
      workTree: process.cwd(),
      timeoutSeconds: 60,
      deps: {
        execBounded: async () => ({
          exitCode: 127,
          timedOut: false,
          isCanceled: false,
          stderr: `${"x".repeat(TAIL_CHARS)}${process.env[name]}\n`,
        }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(127);
    expect(result.timedOut).toBe(false);
    expect(result.isCanceled).toBe(false);
    expect(result.stderrTail).not.toContain("batch-setup-secret-1234");
    expect(result.stderrTail).toContain(`[redacted:${name}]`);
    expect(result.stderrTail.length).toBe(TAIL_CHARS);
    expect(result.stderrTail.endsWith("\n")).toBe(true);
  } finally {
    delete process.env[name];
  }
});

// Usefulness: a secret printed with its final newline is redacted before the tail is stored, so the
// checkpoint and report hold none of its body (issue 2164 review).
test("a newline-terminated secret in stderr is redacted", async () => {
  const name = "BATCH_SETUP_PEM_TOKEN";
  process.env[name] = "-----BEGIN KEY-----\nSYNTHETICKEYBODY\n-----END KEY-----\n";
  try {
    const result = await runSetup({
      command: "setup",
      workTree: process.cwd(),
      timeoutSeconds: 60,
      deps: {
        execBounded: async (file, args, options) => ({
          exitCode: 1,
          timedOut: false,
          isCanceled: false,
          stderr:
            options.stripFinalNewline === false
              ? process.env[name]
              : process.env[name].replace(/\r?\n$/, ""),
        }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.stderrTail).not.toContain("SYNTHETICKEYBODY");
    expect(result.stderrTail).not.toContain("BEGIN KEY");
    expect(result.stderrTail).toContain(`[redacted:${name}]`);
    expect(Buffer.byteLength(result.stderrTail, "utf8")).toBeLessThanOrEqual(TAIL_CHARS);
  } finally {
    delete process.env[name];
  }
});

// Usefulness: the stored tail is capped in UTF-8 bytes, so a non-ASCII stderr cannot exceed the
// documented 8 KiB cap (issue 2164 review).
test("a long non-ASCII stderr tail stays within the UTF-8 byte cap", async () => {
  const result = await runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    deps: {
      execBounded: async () => ({
        exitCode: 1,
        timedOut: false,
        isCanceled: false,
        stderr: "é".repeat(TAIL_CHARS * 2),
      }),
    },
  });
  expect(result.ok).toBe(false);
  expect(Buffer.byteLength(result.stderrTail, "utf8")).toBeLessThanOrEqual(TAIL_CHARS);
  expect(result.stderrTail).not.toContain("\uFFFD");
});

// Usefulness: a cut at a 4-byte character drops the whole character, so the stored tail holds no
// unpaired surrogate or replacement character (issue 2164 review).
test("an emoji at the cutoff leaves no unpaired surrogate", async () => {
  const result = await runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    deps: {
      execBounded: async () => ({
        exitCode: 1,
        timedOut: false,
        isCanceled: false,
        stderr: `${"a".repeat(100)}😀😀${"c".repeat(TAIL_CHARS - 3)}`,
      }),
    },
  });
  expect(result.ok).toBe(false);
  expect(result.stderrTail).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
  );
  expect(result.stderrTail).not.toContain("\uFFFD");
  expect(Buffer.byteLength(result.stderrTail, "utf8")).toBeLessThanOrEqual(TAIL_CHARS);
});

// Usefulness: a setup timeout names the timeout, so the owner does not read it as a failed install.
test("a setup timeout records that the timeout ended it", async () => {
  const result = await runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    deps: {
      execBounded: async () => ({
        exitCode: null,
        timedOut: true,
        isCanceled: false,
        stderr: "",
      }),
    },
  });
  expect(result.ok).toBe(false);
  expect(result.exitCode).toBe(null);
  expect(result.timedOut).toBe(true);
  expect(result.isCanceled).toBe(false);
});

// Usefulness: a canceled setup names the cancel, so the owner does not read it as a failed install.
test("a canceled setup records the cancel", async () => {
  const result = await runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    deps: {
      execBounded: async () => ({
        exitCode: null,
        timedOut: false,
        isCanceled: true,
        stderr: "",
      }),
    },
  });
  expect(result.ok).toBe(false);
  expect(result.exitCode).toBe(null);
  expect(result.timedOut).toBe(false);
  expect(result.isCanceled).toBe(true);
});

// Usefulness: a successful setup records no cause, so an ordinary launch stores no failure detail.
test("a successful setup records no cause", async () => {
  const result = await runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds: 60,
    deps: {
      execBounded: async () => ({ exitCode: 0, timedOut: false, isCanceled: false, stderr: "" }),
    },
  });
  expect(result).toEqual({ ok: true });
});

// Requirement: non-cmd ComSpec keeps origin/main args and no verbatim option (issue 2686) because windowsVerbatimArguments skips quoting a spaced shell path.
test("a Windows setup keeps the earlier arguments for a non-cmd ComSpec", async () => {
  vi.stubEnv("ComSpec", "C:\\Program Files\\Company\\shell.exe");
  onTestFinished(() => vi.unstubAllEnvs());
  let seen;
  const result = await runSetup({
    command: 'node -e "console.log(1)"',
    workTree: "C:/work",
    timeoutSeconds: 60,
    deps: {
      platform: "win32",
      execBounded: async (file, args, options) => {
        seen = { file, args, options };
        return { exitCode: 0, timedOut: false, isCanceled: false, stderr: "" };
      },
    },
  });
  expect(result).toEqual({ ok: true });
  expect(seen.file).toBe("C:\\Program Files\\Company\\shell.exe");
  expect(seen.args).toEqual(["/d", "/s", "/c", 'node -e "console.log(1)"']);
  expect(seen.options.windowsVerbatimArguments).toBeUndefined();
});

// Requirement: Windows setup wraps command in outer quotes with verbatim args (issue 2686) because the arg shape proves the cmd.exe form.
test("a Windows setup passes the quoted command with outer quotes and verbatim arguments", async () => {
  vi.stubEnv("ComSpec", "C:\\Windows\\System32\\cmd.exe");
  onTestFinished(() => vi.unstubAllEnvs());
  let seen;
  const result = await runSetup({
    command: 'node -e "console.log(1)"',
    workTree: "C:/work",
    timeoutSeconds: 60,
    deps: {
      platform: "win32",
      execBounded: async (file, args, options) => {
        seen = { file, args, options };
        return { exitCode: 0, timedOut: false, isCanceled: false, stderr: "" };
      },
    },
  });
  expect(result).toEqual({ ok: true });
  expect(seen.file).toBe("C:\\Windows\\System32\\cmd.exe");
  expect(seen.args).toEqual(["/d", "/s", "/c", '"node -e "console.log(1)""']);
  expect(seen.options.windowsVerbatimArguments).toBe(true);
  expect(seen.options.windowsEndLabel).toBe("setup command");
});

// Requirement: POSIX setup keeps shell, args, and result unchanged (issue 2686) because Windows quoting must not affect POSIX.
test("a POSIX setup passes the command to /bin/sh unchanged", async () => {
  let seen;
  const result = await runSetup({
    command: 'node -e "console.log(1)"',
    workTree: "/work",
    timeoutSeconds: 60,
    deps: {
      platform: "linux",
      execBounded: async (file, args, options) => {
        seen = { file, args, options };
        return { exitCode: 0, timedOut: false, isCanceled: false, stderr: "" };
      },
    },
  });
  expect(result).toEqual({ ok: true });
  expect(seen.file).toBe("/bin/sh");
  expect(seen.args).toEqual(["-c", 'node -e "console.log(1)"']);
  expect(seen.options.windowsVerbatimArguments).toBeUndefined();
});

// Requirement: real Windows setup keeps quoted args, spaced path, and & (issue 2686) because a unit mock cannot prove cmd.exe parsing.
test.skipIf(process.platform !== "win32")(
  "a real Windows setup keeps quoted arguments, a spaced path, and & inside quotes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "setup-args-"));
    const dir = join(root, "my dir");
    await mkdir(dir, { recursive: true });
    const helper = join(dir, "args.mjs");
    const out = join(root, "out.json");
    await writeFile(
      helper,
      "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n",
      "utf8",
    );
    onTestFinished(async () => {
      await removePath(root);
    });
    const command = `"${process.execPath}" "${helper}" "${out}" --name "hello world" --amp "a&b"`;
    const result = await runSetup({ command, workTree: process.cwd(), timeoutSeconds: 30 });
    expect(result).toEqual({ ok: true });
    expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
      "--name",
      "hello world",
      "--amp",
      "a&b",
    ]);
  },
);

// Requirement: runSetup matches cmd.exe-typed text for quoted, redirect, and trailing-backslash cases (issue 2686) because the reference is independent.
test.skipIf(process.platform !== "win32")(
  "a real Windows setup matches the same text typed in cmd.exe",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "setup-ref-"));
    const dir = join(root, "my dir");
    const refDir = join(root, "ref");
    const setupDir = join(root, "setup");
    await mkdir(dir, { recursive: true });
    await mkdir(refDir, { recursive: true });
    await mkdir(setupDir, { recursive: true });
    const helper = join(dir, "args.mjs");
    await writeFile(
      helper,
      "import { appendFileSync } from 'node:fs';\nappendFileSync('args.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');\n",
      "utf8",
    );
    onTestFinished(async () => {
      await removePath(root);
    });
    const command =
      '"' +
      process.execPath +
      '" "' +
      helper +
      '" --name "hello world" --amp "a&b" -e "console.log(1)" && node -e "console.log(1)" > printed.txt && "' +
      process.execPath +
      '" "' +
      helper +
      '" C:\\work\\';
    const ref = await execa(process.env.ComSpec ?? "cmd.exe", ["/d", "/q"], {
      input: command + "\r\n",
      cwd: refDir,
      timeout: 30000,
      reject: false,
    });
    const result = await runSetup({ command, workTree: setupDir, timeoutSeconds: 30 });
    expect(ref.exitCode).toBe(0);
    expect(result).toEqual({ ok: true });
    const expectedArgs = [
      ["--name", "hello world", "--amp", "a&b", "-e", "console.log(1)"],
      ["C:\\work\\"],
    ];
    expect(await readFile(join(refDir, "printed.txt"), "utf8")).toBe("1\n");
    expect(await readFile(join(setupDir, "printed.txt"), "utf8")).toBe(
      await readFile(join(refDir, "printed.txt"), "utf8"),
    );
    expect(await readFile(join(setupDir, "args.jsonl"), "utf8")).toBe(
      await readFile(join(refDir, "args.jsonl"), "utf8"),
    );
    expect(
      (await readFile(join(setupDir, "args.jsonl"), "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line)),
    ).toEqual(expectedArgs);
  },
);

// Usefulness: the fallback argument list passes the real headless parser and continuation
// validation, and a none sandbox is not passed to a non-Codex fallback. Not redundant: the other
// tests use a child double and never parse the real flags.
test("a non-Codex fallback argument list passes real headless validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fallback-args-"));
  try {
    const cwd = resolve("C:/work");
    const transcriptPath = join(dir, "run.json");
    const earlier = {
      cwd,
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null, sessionId: "o-1" },
        worker: { kind: "claude", model: null, effort: null, sessionId: "w-1" },
        reviewer: { kind: "agy", model: null, effort: null, sessionId: "r-1" },
      },
      exitCode: 1,
      events: [
        { type: "action", action: { action: "run_reviewer" } },
        {
          type: "result",
          role: "reviewer",
          result: { status: "error", refusal: "provider-safety" },
        },
        { type: "action", action: { action: "abort", reason: "provider safety" } },
        { type: "gate" },
      ],
    };
    await writeFile(transcriptPath, JSON.stringify(earlier));
    const args = childArguments({
      prepared: { ...prepared, reviewerSandbox: "none" },
      loop: {
        remainingSteps: 5,
        kind: "issue",
        issue: "1",
        number: 1,
        mode: "work-first",
        task: "Work",
      },
      workTree: cwd,
      transcript: transcriptPath,
      maxSteps: 5,
      resume: {
        continueFrom: transcriptPath,
        pr: null,
        reviewer: { kind: "claude", model: "sonnet", effort: null },
      },
    });
    expect(args).not.toContain("--reviewer-sandbox");
    const options = parseArgs(args);
    const roles = {};
    for (const role of ROLE_KINDS) roles[role] = roleState(options, role);
    const read = await readContinuation(transcriptPath);
    expect(() => restoreSessions(roles, read, cwd)).not.toThrow();
    expect(roles.reviewer).toMatchObject({
      kind: "claude",
      model: "sonnet",
      sessionId: null,
    });
    let probes = 0;
    await verifyResolvedModels(roles, {
      probe: async () => {
        probes += 1;
      },
    });
    expect(probes).toBe(0);
  } finally {
    await removePath(dir);
  }
});
// Usefulness: verifies a batch child receives the run-level report format, so every loop in the
// batch reports in the chosen format.
test("a child receives --report-format", () => {
  const args = childArguments({
    prepared: { ...prepared, reportFormat: "json" },
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });

  expect(args[args.indexOf("--report-format") + 1]).toBe("json");
});

// Usefulness: verifies the batch worker shell policy reaches a worker item's child, so the loop
// applies the denial that a role dispatch applies (ADR 0247).
test("a worker child receives --worker-no-shell", () => {
  const args = childArguments({
    prepared: { ...prepared, workerNoShell: true },
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: "run.json", pr: null },
  });

  expect(args).toContain("--worker-no-shell");
});

// Usefulness: verifies a review-only item runs no worker turn, so its child receives no denial and
// the launch stays accepted (ADR 0247).
test("a review-only child gets no --worker-no-shell", () => {
  const args = childArguments({
    prepared: { ...prepared, workerNoShell: true },
    loop: {
      remainingSteps: 5,
      kind: "pr",
      issue: "pr-7",
      number: 7,
      mode: "review-only",
      pr: 7,
      head: "a",
    },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });

  expect(args).not.toContain("--worker-no-shell");
});

// Usefulness: verifies the batch worker browser policy reaches a worker item's child and stays
// off a review-only child, so the denial follows the turns the item runs (ADR 0249).
test("a worker child receives --worker-no-browser and a review-only child gets none", () => {
  const workArgs = childArguments({
    prepared: { ...prepared, workerNoBrowser: true },
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: "run.json", pr: null },
  });
  expect(workArgs).toContain("--worker-no-browser");

  const reviewArgs = childArguments({
    prepared: { ...prepared, workerNoBrowser: true },
    loop: {
      remainingSteps: 5,
      kind: "pr",
      issue: "pr-7",
      number: 7,
      mode: "review-only",
      pr: 7,
      head: "a",
    },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });
  expect(reviewArgs).not.toContain("--worker-no-browser");
});

// Usefulness: verifies the batch isolation list reaches every child mode and stays absent without the flag.
test("a child receives --isolate-roles in every mode and none without it", () => {
  const isolated = {
    ...prepared,
    isolateRoles: ["worker", "reviewer"],
    roles: {
      orchestrator: { kind: "claude", model: null, effort: null },
      worker: { kind: "claude", model: null, effort: null },
      reviewer: { kind: "claude", model: null, effort: null },
    },
  };
  for (const mode of ["work-first", "review-first", "review-only"]) {
    for (const continueFrom of [null, "run.json"]) {
      const args = childArguments({
        prepared: isolated,
        loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode },
        workTree: "C:/work",
        transcript: "run.json",
        maxSteps: 9,
        resume: { continueFrom, pr: null },
      });
      const index = args.indexOf("--isolate-roles");
      expect(index).toBeGreaterThan(-1);
      expect(args[index + 1]).toBe("worker,reviewer");
    }
  }
  const none = childArguments({
    prepared: { ...prepared, isolateRoles: [] },
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });
  const legacy = childArguments({
    prepared: { ...prepared },
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });
  expect(none).not.toContain("--isolate-roles");
  expect(none).toEqual(legacy);
});

// Usefulness: a batch child receives --fallback-worker-model only for a non-review-only item when
// the configured fallback is set, is not refused, and differs from the model it launches with.
test("a batch child receives --fallback-worker-model only when it is usable for this child", () => {
  const opencode = {
    ...prepared,
    roles: {
      ...prepared.roles,
      worker: { kind: "opencode", model: "p/primary", effort: "high" },
    },
    fallbackWorkerModel: "p/fallback",
  };
  const argsForWorker = (override = {}, resume = { continueFrom: null, pr: null }) =>
    childArguments({
      prepared: override.prepared ?? opencode,
      loop: {
        remainingSteps: 5,
        kind: "issue",
        issue: "1",
        number: 1,
        mode: "work-first",
        ...override.loop,
      },
      workTree: "C:/work",
      transcript: "run.json",
      maxSteps: 9,
      resume: override.resume ?? resume,
      ...override.options,
    });
  const fallbackOf = (args) =>
    args.includes("--fallback-worker-model")
      ? args[args.indexOf("--fallback-worker-model") + 1]
      : null;
  expect(fallbackOf(argsForWorker())).toBe("p/fallback");
  expect(
    fallbackOf(argsForWorker({ loop: { mode: "review-only", kind: "pr", pr: 7 } })),
  ).toBeNull();
  expect(fallbackOf(argsForWorker({ options: { fallbackWorkerModelRefused: true } }))).toBeNull();
  expect(fallbackOf(argsForWorker({ options: { workerModel: "p/fallback" } }))).toBeNull();
  expect(
    fallbackOf(argsForWorker({ prepared: { ...opencode, fallbackWorkerModel: null } })),
  ).toBeNull();
});

// Usefulness: the fresh batch child omits the flag when the fallback equals the primary model for
// OpenCode after the variant comparison.
test("a batch child omits an OpenCode fallback that names the same primary model", () => {
  const preparedSame = {
    ...prepared,
    roles: {
      ...prepared.roles,
      worker: { kind: "opencode", model: "p/primary#high", effort: null },
    },
    fallbackWorkerModel: "p/primary",
  };
  const args = childArguments({
    prepared: preparedSame,
    loop: { remainingSteps: 5, kind: "issue", issue: "1", number: 1, mode: "work-first" },
    workTree: "C:/work",
    transcript: "run.json",
    maxSteps: 9,
    resume: { continueFrom: null, pr: null },
  });
  expect(args).not.toContain("--fallback-worker-model");
});

// Usefulness: only a well-formed worker timeout report reaches the supervisor; other IPC messages
// and a single-timeout count are ignored.
test("parseWorkerTimeoutReport validates the IPC report shape", () => {
  expect(
    parseWorkerTimeoutReport({ type: "worker-timeouts", count: 2, fallbackWorkerModel: null }),
  ).toEqual({ count: 2, fallbackWorkerModel: null });
  expect(
    parseWorkerTimeoutReport({
      type: "worker-timeouts",
      count: 3,
      fallbackWorkerModel: "p/fallback",
    }),
  ).toEqual({ count: 3, fallbackWorkerModel: "p/fallback" });
  for (const message of [
    null,
    "worker-timeouts",
    [],
    { type: "other", count: 2, fallbackWorkerModel: null },
    { type: "worker-timeouts", count: 1, fallbackWorkerModel: null },
    { type: "worker-timeouts", count: "2", fallbackWorkerModel: null },
    { type: "worker-timeouts", count: 2 },
    { type: "worker-timeouts", count: 2, fallbackWorkerModel: "" },
    { type: "worker-timeouts", count: 2, fallbackWorkerModel: 7 },
    { type: "worker-timeouts", count: 2, fallbackWorkerModel: null, extra: true },
  ]) {
    expect(parseWorkerTimeoutReport(message), JSON.stringify(message)).toBeNull();
  }
});

// Usefulness: verifies the copy opt-out adds exactly one flag to the child of every item kind and
// mode, review-only included, because a review-only child copies local files too.
test("every child receives --no-copy-local-files and no other change", () => {
  for (const kind of ["issue", "pr", "task"]) {
    for (const mode of ["work-first", "review-first", "review-only"]) {
      const options = {
        loop: { remainingSteps: 5, kind, mode, pr: kind === "pr" ? 7 : null, head: "a" },
        workTree: "C:/work",
        transcript: "run.json",
        maxSteps: 9,
        resume: { continueFrom: null, pr: null },
      };
      const without = childArguments({ ...options, prepared });
      const withFlag = childArguments({
        ...options,
        prepared: { ...prepared, noCopyLocalFiles: true },
      });
      expect(withFlag.filter((arg) => arg !== "--no-copy-local-files")).toEqual(without);
      expect(withFlag).toHaveLength(without.length + 1);
    }
  }
});

// Usefulness: verifies a child without the copy opt-out keeps its exact arguments and order, for a
// fresh launch, a continuation, a review-only item, and a pull request item.
test("a child without the copy opt-out keeps its exact arguments", () => {
  const roles = "--orchestrator codex --worker claude --reviewer agy --cwd C:/work --task work";
  const run = "--max-steps 9 --transcript run.json";
  const fresh = { continueFrom: null, pr: null };
  const cases = [
    [{ kind: "issue" }, fresh, `${run} --require-accept --timeout 60`, "--worker-no-shell"],
    [
      { kind: "issue" },
      { continueFrom: "run.json", pr: 7 },
      `${run} --require-accept --timeout 60`,
      "--worker-no-shell --continue-from run.json --pr 7 --require-ci 7",
    ],
    [{ kind: "issue", mode: "review-only" }, fresh, `${run} --mode review-only --timeout 60`, ""],
    [
      { kind: "pr", mode: "review-first", pr: 7, head: "a" },
      fresh,
      `${run} --mode review-first --require-accept --timeout 60`,
      "--worker-no-shell --pr 7 --require-ci 7",
    ],
  ];
  for (const setting of [{}, { noCopyLocalFiles: false }]) {
    for (const [loop, resume, middle, tail] of cases) {
      const args = childArguments({
        prepared: { ...prepared, workerNoShell: true, ...setting },
        loop: { remainingSteps: 5, task: "work", ...loop },
        workTree: "C:/work",
        transcript: "run.json",
        maxSteps: 9,
        resume,
      });
      expect(args).toEqual(`${roles} ${middle} ${tail}`.trim().split(" "));
    }
  }
});

// Runs `runSetup` on the Windows path of `execBounded`, over a running shell that `finish` ends.
function windowsSetup({ timeoutSeconds = 60, signal } = {}) {
  const { promise, resolve } = Promise.withResolvers();
  const node = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  setupChild.spawn = () => ({
    pid: 4242,
    kill: () => true,
    nodeChildProcess: node,
    // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
    then: (...callbacks) => promise.then(...callbacks),
  });
  vi.stubEnv("ComSpec", "C:\\Windows\\System32\\cmd.exe");
  const finish = (exitCode) => {
    node.exitCode = exitCode;
    resolve({ exitCode, timedOut: false, isCanceled: false, stderr: "" });
  };
  onTestFinished(() => {
    finish(1);
    setupChild.spawn = null;
    vi.unstubAllEnvs();
    vi.mocked(endWindowsTurn).mockReset();
  });
  const run = runSetup({
    command: "setup",
    workTree: process.cwd(),
    timeoutSeconds,
    signal,
    deps: { platform: "win32" },
  });
  return { run, finish };
}

// Requirement: a setup command that ends on its own starts no step, so no helper and no process-table read.
test("runs no turn end step for a setup command that ends on its own", async () => {
  const { run, finish } = windowsSetup({ signal: new AbortController().signal });
  finish(0);
  expect(await run).toEqual({ ok: true });
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: a deferred give-up keeps the setup timeout, and a cancel after the late step does not
// rename it (issue 2807).
test.each([
  ["during the late step", 11_200, true],
  ["after the late step", 12_000, false],
])("names a timed-out setup command with a cancel %s", async (_name, cancelAt, isCanceled) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const controller = new AbortController();
  const step = Promise.withResolvers();
  vi.mocked(endWindowsTurn).mockReturnValue(step.promise);
  const { run } = windowsSetup({ timeoutSeconds: 1, signal: controller.signal });
  // The timeout is at 1 s, the give-up of a call with no deferral at 11 s, the step end at 11.5 s.
  setTimeout(step.resolve, 11_500);
  setTimeout(() => controller.abort(), cancelAt);
  await vi.advanceTimersByTimeAsync(14_000);
  expect(await run).toMatchObject({ ok: false, timedOut: true, isCanceled });
});

// Requirement: `runSetup` turns the step on, and its result keeps the trigger when the step ends the shell.
test.each([
  ["timeout", { timedOut: true, isCanceled: false }],
  ["cancel", { timedOut: false, isCanceled: true }],
])("runs the turn end step at the %s of a setup command", async (kind, fields) => {
  const controller = new AbortController();
  const step = Promise.withResolvers();
  vi.mocked(endWindowsTurn).mockReturnValue(step.promise);
  const { run, finish } = windowsSetup({
    timeoutSeconds: kind === "timeout" ? 0.05 : 60,
    signal: controller.signal,
  });
  if (kind === "cancel") controller.abort();
  await vi.waitFor(() => expect(endWindowsTurn).toHaveBeenCalledOnce());
  expect(vi.mocked(endWindowsTurn).mock.calls[0][0]).toMatchObject({
    rootPid: 4242,
    label: "setup command",
  });
  finish(0);
  step.resolve();
  expect(await run).toMatchObject({ ok: false, ...fields });
});

// Usefulness: acceptance (ADR 0391) — task argument choice, exact bytes, and command-line length.
test("long batch tasks use --task-file with exact bytes and short tasks keep --task", async () => {
  expect(TASK_ARGUMENT_FILE_BYTES).toBe(8192);
  const dir = await mkdtemp(join(tmpdir(), "batch-task-"));
  try {
    const paths = batchPaths(dir);
    const file = paths.taskFile("20260101-000000-abcdef01", 1);
    const exact = "é\r\n".repeat(3000) + "end";
    expect(Buffer.byteLength(exact, "utf8")).toBeGreaterThan(8192);
    const small = "a".repeat(8192);
    const smallArgs = childArguments({
      prepared,
      loop: {
        remainingSteps: 5,
        kind: "issue",
        issue: 1,
        number: 1,
        mode: "work-first",
        task: small,
      },
      workTree: "C:/work",
      transcript: "run.json",
      maxSteps: 9,
      resume: { continueFrom: null, pr: null },
    });
    expect(smallArgs).toContain("--task");
    expect(smallArgs).not.toContain("--task-file");

    expect(await writeBatchTaskFile(file, exact)).toBe(true);
    expect(await readFile(file, "utf8")).toBe(exact);
    const writes = [];
    const spyWrite = async (...args) => {
      writes.push(args);
      return writeFile(...args);
    };
    expect(await writeBatchTaskFile(file, exact, spyWrite)).toBe(false);
    expect(writes).toEqual([]);
    expect(await writeBatchTaskFile(file, `${exact}x`, spyWrite)).toBe(true);
    expect(writes).toHaveLength(1);
    const base = {
      prepared,
      workTree: "C:/work",
      transcript: "run.json",
      maxSteps: 9,
      taskFile: file,
    };
    const scenarios = [
      ["fresh", "é\r\n".repeat(3000) + "end", { continueFrom: null, pr: null }],
      ["continue", exact, { continueFrom: "run.json", pr: null }],
      ["replaced", "ñ\r\n".repeat(3000) + "new", { continueFrom: null, pr: null }],
      ["fallback", exact, { continueFrom: null, pr: null }],
    ];
    for (const [, task, resume] of scenarios) {
      const args = childArguments({
        ...base,
        loop: { remainingSteps: 5, kind: "issue", issue: 1, number: 1, mode: "work-first", task },
        resume,
        workerModel: "fallback-model",
        fallbackWorkerModelUsable: true,
      });
      expect(args).toContain("--task-file");
      expect(args[args.indexOf("--task-file") + 1]).toBe(resolve(file));
      expect(args).not.toContain(task);
    }
    const huge = "x".repeat(65_536);
    expect(() =>
      childArguments({
        ...base,
        taskFile: null,
        loop: {
          remainingSteps: 5,
          kind: "issue",
          issue: 1,
          number: 1,
          mode: "work-first",
          task: huge,
        },
        resume: { continueFrom: null, pr: null },
      }),
    ).toThrow("8,192 bytes");
    const hugeArgs = childArguments({
      ...base,
      loop: {
        remainingSteps: 5,
        kind: "issue",
        issue: 1,
        number: 1,
        mode: "work-first",
        task: huge,
      },
      resume: { continueFrom: null, pr: null },
    });
    const commandLineLength = hugeArgs.reduce((sum, arg) => sum + String(arg).length + 3, 0);
    expect(commandLineLength).toBeLessThan(32_767);
    expect(hugeArgs).not.toContain(huge);
  } finally {
    await removePath(dir);
  }
});
