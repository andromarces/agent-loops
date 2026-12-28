import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so the in-process runs start no git process.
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

import { main } from "../src/cli.mjs";
import { isolateCliRefusal } from "../src/lib/isolate-roles.mjs";
import { createWithContinueRepo } from "./git-helpers.mjs";

const withContinueRepo = createWithContinueRepo(gitDouble);

const BASE = [
  "--orchestrator",
  "claude",
  "--worker",
  "claude",
  "--reviewer",
  "claude",
  "--task",
  "isolation task",
];

const WORK = JSON.stringify({ action: "run_worker", prompt: "w" });
const REVIEW = JSON.stringify({ action: "run_reviewer", prompt: "r" });
const ABORT = JSON.stringify({ action: "abort", reason: "done" });
const PROBE_PROMPT = "Reply with the single word OK.";

function recordingAgents(calls, actions = [ABORT]) {
  return {
    claude: {
      async run(state, prompt, options) {
        calls.push({ role: options.role, prompt, options });
        state.sessionId ??= `${options.role}-session`;
        if (options.role === "orchestrator" && prompt !== PROBE_PROMPT) {
          return actions.shift() ?? ABORT;
        }
        if (prompt === PROBE_PROMPT) return "OK";
        return "done";
      },
    },
  };
}

const errorText = (spy) => spy.mock.calls.map((call) => call.join(" ")).join("\n");
const transcriptOf = async (path) => JSON.parse(await readFile(path, "utf8"));

function probeTranscript(repo, options, roles = {}) {
  const role = (kind) => ({
    kind,
    model: null,
    effort: null,
    sessionId: `${kind}-session`,
    resolvedModel: `${kind}-model`,
  });
  return JSON.stringify({
    task: "isolation task",
    cwd: repo,
    options: {
      maxSteps: 2,
      reportFormat: "json",
      timeout: 3600,
      requireAccept: false,
      pr: null,
      requireCi: null,
      ...options,
    },
    roles: {
      orchestrator: role("claude"),
      worker: role("claude"),
      reviewer: role("claude"),
      ...roles,
    },
    events: [],
    exitCode: 1,
    error: null,
    warnings: [],
  });
}

afterEach(() => {
  gitDouble.answer = null;
});

// Usefulness: verifies a run without the flag passes no isolate option and stores no field.
test("a headless run without --isolate-roles leaves every adapter option unset", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", transcriptPath],
      recordingAgents(calls, [WORK, ABORT]),
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.options.isolate).toBeFalsy();
    expect((await transcriptOf(transcriptPath)).options.isolateRoles).toBeUndefined();
  });
});

// Usefulness: verifies only named roles receive isolation, and the transcript keeps the normalized list.
test("a headless run isolates named roles only and stores the normalized list", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--transcript",
        transcriptPath,
        "--isolate-roles",
        "reviewer, orchestrator, reviewer",
      ],
      recordingAgents(calls, [WORK, REVIEW, ABORT]),
    );
    expect(calls.find((call) => call.role === "orchestrator").options.isolate).toBe(true);
    expect(calls.find((call) => call.role === "worker").options.isolate).toBeFalsy();
    expect(calls.find((call) => call.role === "reviewer").options.isolate).toBe(true);
    expect((await transcriptOf(transcriptPath)).options.isolateRoles).toEqual([
      "orchestrator",
      "reviewer",
    ]);
  });
});

// Usefulness: verifies the headless parser accepts all three role names in the isolation list.
test("a headless run accepts all three role names in --isolate-roles", async () => {
  await withContinueRepo(async (repo) => {
    const calls = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--isolate-roles",
        "orchestrator,worker,reviewer",
      ],
      recordingAgents(calls, [WORK, ABORT]),
    );
    for (const call of calls) expect(call.options.isolate).toBe(true);
  });
});

// Usefulness: verifies each named role with an unverified CLI is refused before any turn or state.
test("a headless --isolate-roles refuses an unverified named role CLI with no turn", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const cases = [
      ["orchestrator", "codex"],
      ["worker", "codex"],
      ["reviewer", "agy"],
      ["worker", "muse"],
    ];
    for (const [role, cli] of cases) {
      errorSpy.mockClear();
      const calls = [];
      const args = [...BASE, "--cwd", repo, "--transcript", transcriptPath];
      args[args.indexOf(`--${role}`) + 1] = cli;
      await main([...args, "--isolate-roles", role], recordingAgents(calls));
      expect(process.exitCode).toBe(1);
      expect(errorText(errorSpy)).toContain(role);
      expect(errorText(errorSpy)).toContain(cli);
      expect(errorText(errorSpy)).toContain(isolateCliRefusal(role, cli).split(":")[0]);
      expect(calls).toEqual([]);
      await expect(readFile(transcriptPath, "utf8")).rejects.toThrow();
    }
  });
});

// Usefulness: verifies the list parser refuses an empty list, empty name, and unknown role.
test("a headless --isolate-roles refuses an empty list, empty name, or unknown role", async () => {
  await withContinueRepo(async (repo, _path, errorSpy) => {
    for (const value of ["", "worker,", "bogus"]) {
      errorSpy.mockClear();
      const calls = [];
      await main([...BASE, "--cwd", repo, "--isolate-roles", value], recordingAgents(calls));
      expect(process.exitCode).toBe(1);
      expect(errorText(errorSpy)).toContain("orchestrator, worker, reviewer");
      expect(calls).toEqual([]);
    }
  });
});

// Usefulness: verifies continuation keeps the stored list and accepts an equal normalized list.
test("--continue-from keeps the stored isolation list and accepts its normalized equal", async () => {
  await withContinueRepo(async (repo) => {
    const storedPath = join(repo, "stored.json");
    const created = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--transcript",
        storedPath,
        "--isolate-roles",
        "reviewer,worker",
      ],
      recordingAgents(created, [WORK, ABORT]),
    );
    expect((await transcriptOf(storedPath)).options.isolateRoles).toEqual(["worker", "reviewer"]);

    const kept = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", storedPath],
      recordingAgents(kept, [WORK, ABORT]),
    );
    expect(kept.find((call) => call.role === "worker").options.isolate).toBe(true);

    const equal = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        storedPath,
        "--isolate-roles",
        " worker , reviewer ,worker ",
      ],
      recordingAgents(equal, [WORK, ABORT]),
    );
    expect(equal.find((call) => call.role === "worker").options.isolate).toBe(true);
  });
});

// Usefulness: verifies continuation refuses a changed list in both directions and after none was stored.
test("--continue-from refuses any different isolation list in both directions", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const openPath = join(repo, "open.json");
    const openCalls = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", openPath],
      recordingAgents(openCalls, [WORK, ABORT]),
    );
    expect((await transcriptOf(openPath)).options.isolateRoles).toBeUndefined();

    const storedPath = join(repo, "stored.json");
    const storedCalls = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--transcript",
        storedPath,
        "--isolate-roles",
        "worker,reviewer",
      ],
      recordingAgents(storedCalls, [WORK, ABORT]),
    );

    const cases = [
      [openPath, "worker", transcriptPath],
      [storedPath, "worker", transcriptPath],
      [storedPath, "orchestrator", transcriptPath],
    ];
    for (const [from, list, writePath] of cases) {
      errorSpy.mockClear();
      const calls = [];
      await main(
        [
          ...BASE,
          "--cwd",
          repo,
          "--max-steps",
          "2",
          "--continue-from",
          from,
          "--transcript",
          writePath,
          "--isolate-roles",
          list,
        ],
        recordingAgents(calls),
      );
      expect(process.exitCode).toBe(1);
      expect(errorText(errorSpy)).toContain("--isolate-roles cannot be changed by --continue-from");
      expect(calls).toEqual([]);
      await expect(readFile(writePath, "utf8")).rejects.toThrow();
    }
  });
});

// Usefulness: verifies continuation refuses each malformed stored isolate list before any probe turn.
test("--continue-from refuses a malformed stored isolateRoles value", async () => {
  await withContinueRepo(async (repo, _path, errorSpy) => {
    const badValues = [
      "worker",
      null,
      [],
      ["bogus"],
      ["worker", "worker"],
      ["reviewer", "worker"],
      [1],
      { role: "worker" },
    ];
    for (const bad of badValues) {
      const path = join(repo, "bad.json");
      await writeFile(path, probeTranscript(repo, { isolateRoles: bad }));
      errorSpy.mockClear();
      const calls = [];
      await main(
        [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", path],
        recordingAgents(calls),
      );
      expect(process.exitCode).toBe(1);
      expect(errorText(errorSpy)).toContain("invalid isolateRoles option");
      expect(calls).toEqual([]);
    }
  });
});

// Usefulness: verifies a continued run rechecks every named role CLI before any probe turn.
test("--continue-from refuses a named role CLI with no verified isolation form", async () => {
  await withContinueRepo(async (repo, _path, errorSpy) => {
    const path = join(repo, "roles.json");
    const transcript = JSON.parse(
      probeTranscript(
        repo,
        { isolateRoles: ["worker"] },
        {
          worker: {
            kind: "codex",
            model: null,
            effort: null,
            sessionId: "w-1",
            resolvedModel: "gpt-x",
          },
        },
      ),
    );
    await writeFile(path, JSON.stringify(transcript));
    const args = [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", path];
    args[args.indexOf("--worker") + 1] = "codex";
    const calls = [];
    await main(args, recordingAgents(calls, [ABORT]));
    expect(process.exitCode).toBe(2);
    expect(errorText(errorSpy)).toContain("--isolate-roles");
    expect(errorText(errorSpy)).toContain("worker");
    expect(errorText(errorSpy)).toContain("codex");
    expect(calls).toEqual([]);
  });
});

// Usefulness: verifies each model probe carries isolation for named roles only.
test("a continued run passes isolation to the probe of each named role only", async () => {
  await withContinueRepo(async (repo) => {
    for (const list of [["worker"], ["reviewer"], ["orchestrator"]]) {
      const path = join(repo, `probe-${list[0]}.json`);
      await writeFile(path, probeTranscript(repo, { isolateRoles: list }));
      const calls = [];
      await main(
        [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", path],
        recordingAgents(calls, [ABORT]),
      );
      const probes = calls.filter((call) => call.prompt === PROBE_PROMPT);
      expect(probes).toHaveLength(3);
      for (const probe of probes) {
        expect(probe.options.isolate).toBe(list.includes(probe.role) ? true : undefined);
      }
    }
  });
});
