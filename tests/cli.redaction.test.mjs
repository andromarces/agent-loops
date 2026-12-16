import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";
import { main } from "../src/cli.mjs";
import { removePath } from "./fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir, createTempRepo } from "./git-helpers.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";

// `cleanRepoGit` doubles every Git guard and read of this case; `tests/git-helpers.mjs` lists them.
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

const newDoubleRepo = async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  return repo;
};

afterEach(() => {
  gitDouble.answer = null;
});

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

const BASE = ["--orchestrator", "codex", "--worker", "claude", "--reviewer", "agy", "--task", "t"];

// Usefulness: acceptance (#537). The fallback text for an empty thrown value goes through the
// shared redactor. An environment value that matches part of it never reaches the transcript or
// stderr.
test("the fallback error text for an empty thrown value is redacted", async () => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "empty error";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
  const agents = {
    codex: {
      async run() {
        throw "";
      },
    },
    claude: { async run() {} },
    agy: { async run() {} },
  };
  try {
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    const expected = "Run failed with an [redacted:SYNTH_PROBE_TOKEN] message.";
    expect(transcript.error).toBe(expected);
    expect(errorSpy).toHaveBeenLastCalledWith(`\n${expected}`);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies a command text that holds the value of a secret-named environment variable
// reaches three places as `[redacted:NAME]`. Those places are the transcript options, the
// transcript events, and the stderr report of a fatal run. The file that a parent keeps never holds
// the secret (issue #431, ADR 0017).
test("a secret value in the command text is redacted in the transcript and the stderr report", async () => {
  const repo = await createTempRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "synthetic-probe-value-8f3a1c";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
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
        `node -e "console.log('ok')" ${synthetic}`,
        "--cwd",
        repo,
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(1);
    const transcript = await readFile(transcriptPath, "utf8");
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(JSON.parse(transcript).options.testCmd).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(
      JSON.parse(transcript).events.find((e) => e.type === "test-run").testRun.command,
    ).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(report).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(transcript).not.toContain(synthetic);
    expect(report).not.toContain(synthetic);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies each headless refusal that echoes an argument prints a secret-named
// environment value as `[redacted:NAME]`. A command passed unquoted, a mistyped flag, or a bad
// value never puts the secret on stderr (issue #431, ADR 0017).
test.each([
  ["an unknown flag with a value", ["--bogus=SECRET"]],
  [
    "an unquoted command that leaves the secret as a stray argument",
    ["--test-cmd", "node", "SECRET"],
  ],
  ["a bad --mode value", ["--mode", "SECRET"]],
  ["an unsupported worker", ["--worker", "SECRET"]],
  [
    "a malformed --test-cmd-timeout beside the command",
    ["--test-cmd", "echo SECRET", "--test-cmd-timeout", "SECRET"],
  ],
  ["an unreadable --task-file", ["--task-file", "SECRET"]],
])("a headless refusal for %s redacts the secret", async (_name, extra) => {
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "synthetic-probe-value-8f3a1c";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
  try {
    const argv = [...BASE, ...extra].map((arg) => arg.replaceAll("SECRET", synthetic));
    const withoutTask = extra[0] === "--task-file" ? argv.filter((_a, i) => i < 6 || i > 7) : argv;
    await main(withoutTask, {});
    expect(process.exitCode).toBe(1);
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(report).not.toContain(synthetic);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
  }
});

// Usefulness: verifies a fatal headless error whose text holds a secret-named environment value
// reaches two places as `[redacted:NAME]`. Those places are the stderr report and the transcript
// error (issue #431, ADR 0017).
test("a fatal headless error redacts a secret value in the stderr report and the transcript", async () => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "synthetic-probe-value-8f3a1c";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
  const agents = {
    codex: {
      async run() {
        throw new Error(`orchestrator crashed near ${synthetic}`);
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
    expect(process.exitCode).toBe(1);
    const transcript = await readFile(transcriptPath, "utf8");
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(transcript).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(report).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(transcript).not.toContain(synthetic);
    expect(report).not.toContain(synthetic);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies a thrown value whose message is not a string, or that is not an Error, is
// redacted. The headless stderr report and the transcript hold no secret-named environment value. A
// non-string message cannot bypass the shared sink (issue #431, ADR 0017).
test.each([
  ["an object message", (secret) => ({ message: { detail: secret } })],
  ["an array message", (secret) => ({ message: [secret] })],
  ["a thrown string", (secret) => secret],
])("a headless thrown value with %s is redacted", async (_name, make) => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "synthetic-probe-value-8f3a1c";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
  const agents = {
    codex: {
      async run() {
        throw make(synthetic);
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
    expect(process.exitCode).toBe(1);
    const transcript = await readFile(transcriptPath, "utf8");
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(transcript).not.toContain(synthetic);
    expect(report).not.toContain(synthetic);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies the headless transcript write warning prints a secret-named environment
// value in the transcript path or the error as `[redacted:NAME]` (issue #431, ADR 0017).
test("the headless transcript write warning redacts a secret value", async () => {
  const repo = await newDoubleRepo();
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const synthetic = "synthetic-probe-value-8f3a1c";
  process.env.SYNTH_PROBE_TOKEN = synthetic;
  try {
    const blocker = join(repo, "blocker");
    await writeFile(blocker, "x");
    await main([...BASE, "--cwd", repo, "--transcript", join(blocker, synthetic, "t.json")], {});
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(report).toContain("Failed to write transcript");
    expect(report).toContain("[redacted:SYNTH_PROBE_TOKEN]");
    expect(report).not.toContain(synthetic);
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies the headless stderr report and transcript redact a value that holds a quote
// and a backslash. A thrown object carries the value (issue #431, ADR 0017).
test("a headless thrown object that holds a value with a quote and a backslash is redacted", async () => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const value = 'synthetic"probe\\value-8f3a1c';
  process.env.SYNTH_PROBE_TOKEN = value;
  const agents = {
    codex: {
      async run() {
        throw { message: { detail: value } };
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
    const transcript = await readFile(transcriptPath, "utf8");
    const report = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    for (const text of [transcript, report]) {
      expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
    }
    expect(report).toContain("[redacted:SYNTH_PROBE_TOKEN]");
  } finally {
    delete process.env.SYNTH_PROBE_TOKEN;
    errorSpy.mockRestore();
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies a synthetic token URL in a child response is redacted in the headless
// transcript, while the JSON stays valid and the report record parses (issue #2403, ADR 0275).
test("a synthetic token URL in a child response is redacted in the headless transcript", async () => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const syntheticUrl =
    "https://raw.githubusercontent.com/owner/repo/ref/src/file.js?token=SYNTHETICTOKEN123&x=1";
  const redactedUrl =
    "https://raw.githubusercontent.com/owner/repo/ref/src/file.js?token=[redacted:token]&x=1";
  const report = `\`\`\`agent-loop-report
${JSON.stringify({ conclusion: "done", why: `read ${syntheticUrl}`, blockers: "none" })}
\`\`\``;
  let orchestratorCalls = 0;
  const agents = {
    codex: {
      async run() {
        orchestratorCalls++;
        return orchestratorCalls === 1
          ? JSON.stringify({ action: "run_worker", prompt: "w" })
          : JSON.stringify({
              action: "finish",
              summary: {
                changed: "a",
                verified: "b",
                deferred: "c",
                notDone: "d",
                open: "e",
              },
            });
      },
    },
    claude: {
      async run() {
        return report;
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
    const raw = await readFile(transcriptPath, "utf8");
    expect(raw).toContain(redactedUrl);
    expect(raw).not.toContain("SYNTHETICTOKEN123");
    const transcript = JSON.parse(raw);
    const result = transcript.events.find(
      (event) => event.type === "result" && event.role === "worker",
    );
    expect(result.result.report.why).toBe(`read ${redactedUrl}`);
  } finally {
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});

// Usefulness: verifies a report that quotes contents JSON with doubled backslashes is redacted in
// the nested transcript report and the raw response (issue #2403, ADR 0275).
test("a quoted contents JSON report with doubled backslashes is redacted in the headless transcript", async () => {
  const repo = await newDoubleRepo();
  const transcriptPath = join(repo, "transcript.json");
  const origExitCode = process.exitCode;
  const b = "\\".repeat(2);
  const escapedUrl = `https:${b}/${b}/raw.githubusercontent.com${b}/owner${b}/repo${b}/file?token=SYNTHETICTOKEN123&x=1`;
  const report = `\`\`\`agent-loop-report
${JSON.stringify({ conclusion: "done", why: `contents ${JSON.stringify({ download_url: escapedUrl })}`, blockers: "none" })}
\`\`\``;
  let orchestratorCalls = 0;
  const agents = {
    codex: {
      async run() {
        orchestratorCalls++;
        return orchestratorCalls === 1
          ? JSON.stringify({ action: "run_worker", prompt: "w" })
          : JSON.stringify({
              action: "finish",
              summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
            });
      },
    },
    claude: {
      async run() {
        return report;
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
    const raw = await readFile(transcriptPath, "utf8");
    expect(raw).not.toContain("SYNTHETICTOKEN123");
    const transcript = JSON.parse(raw);
    const result = transcript.events.find(
      (event) => event.type === "result" && event.role === "worker",
    );
    expect(result.result.report.why).toContain("[redacted:token]");
    expect(result.result.response).not.toContain("SYNTHETICTOKEN123");
  } finally {
    process.exitCode = origExitCode;
    await removePath(repo);
  }
});
