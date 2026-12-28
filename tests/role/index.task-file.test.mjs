import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  repos,
  setup,
  withRepo,
} from "./helpers.mjs";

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

const newRunRepo = () => newCleanRunRepo(gitDouble);

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

// Directory for task and prompt files; `cleanup` removes it through `repos`.
async function createInputDir() {
  const dir = await mkdtemp(join(tmpdir(), "role-task-file-"));
  repos.push(dir);
  return dir;
}

// INIT_OVERRIDES minus its --task pair.
const INIT_WITHOUT_TASK = INIT_OVERRIDES.filter(
  (value, i) => value !== "--task" && INIT_OVERRIDES[i - 1] !== "--task",
);

// Usefulness: acceptance (#211) — role init takes the task from a file, verbatim, into the state file.
test("role init --task-file stores the file content as the task", async () => {
  const repo = await newRunRepo();
  const path = join(await createInputDir(), "role-task.md");
  await writeFile(path, "Multi-line\ntask.\n");
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", path]), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "continue working",
    },
  );
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).task).toBe("Multi-line\ntask.\n");
});

// Usefulness: acceptance (#211) — `--task-file -` reads the task from stdin, with the prompt from --prompt-file.
test("role init --task-file - reads the task from stdin", async () => {
  const repo = await newRunRepo();
  const prompt = join(await createInputDir(), "role-prompt.md");
  await writeFile(prompt, "Do the work.");
  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", "-", "--prompt-file", prompt]),
      repo,
    ),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "Task from stdin.\n",
    },
  );
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).task).toBe("Task from stdin.\n");
});

// Usefulness: stdin holds one input, so the task and the prompt cannot both come from it.
test("role init --task-file - without --prompt-file fails", async () => {
  const repo = await newRunRepo();
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", "-"]), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "Task from stdin.\n",
    },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--prompt-file");
});

// Usefulness: acceptance (#211) — a task from two sources fails with a clear error at parse time.
test("role --task with --task-file fails", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--task", "t", "--task-file", "task.md"])).toThrow(
    "--task and --task-file cannot be combined.",
  );
});

// Usefulness: acceptance (#211) — the empty-task check applies to the file content on init.
test("role init with an empty task file fails and writes no state", async () => {
  const repo = await newRunRepo();
  const path = join(await createInputDir(), "role-empty.md");
  await writeFile(path, "  \n");
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", path]), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "continue working",
    },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("Init requires --task");
});

// Usefulness: acceptance (#211, review) — `--task-file` is an init flag like `--task`, so
// every later operation that refuses `--task` refuses it too, and the run stays untouched.
test("--task-file after init is refused wherever --task is refused", async () => {
  const repo = await newRunRepo();
  const deps = {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: async () => "continue working",
  };
  const init = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), deps);
  expect(init.exitCode).toBe(0);
  const taskFile = join(await createInputDir(), "later-task.md");
  await writeFile(taskFile, "Other task.");

  const operations = [
    ["finish", []],
    ["abort", ["--reason", "stop"]],
    ["extend", ["--parent-session", "parent-sess-1", "--max-steps", "9"]],
  ];
  for (const [operation, flags] of operations) {
    const argv = (taskFlag) => [operation, "--cwd", "<repo>", ...flags, ...taskFlag];
    const withTask = await executeRoleCommand(
      withRepo(argv(["--task", "Other task."]), repo),
      deps,
    );
    const withFile = await executeRoleCommand(
      withRepo(argv(["--task-file", taskFile]), repo),
      deps,
    );
    expect(withTask.exitCode, operation).toBe(1);
    expect(withFile.exitCode, operation).toBe(1);
    expect(withTask.payload.error, operation).toContain("--task cannot be changed after init");
    expect(withFile.payload.error, operation).toContain("--task-file cannot be changed after init");
  }
  const dispatched = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", taskFile]), repo),
    deps,
  );
  expect(dispatched.exitCode).toBe(1);
  expect(dispatched.payload.error).toContain("Existing run is");

  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("active");
  expect(state.task).toBe("Fix the flaky test.");
  expect(state.reason).toBeUndefined();
  expect(state.maxSteps).not.toBe(9);
});

// Usefulness: acceptance (ADR 0391) — role task inputs refuse over the limit before a turn.
test("role --task and --task-file refuse over 65,536 bytes and init at it", async () => {
  const repo = await newRunRepo();
  const over = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task", "a".repeat(65_537)]), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "p",
    },
  );
  expect(over.exitCode).toBe(1);
  expect(over.payload.error).toContain("--task");
  expect(over.payload.error).toContain("65537");
  const overFile = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", await roleTaskFile("a".repeat(65_537))]),
      repo,
    ),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "p",
    },
  );
  expect(overFile.exitCode).toBe(1);
  expect(overFile.payload.error).toContain("--task-file");
  expect(overFile.payload.error).toContain("65537");
  const multibyte = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task", "é".repeat(32_769)]), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "p",
    },
  );
  expect(multibyte.exitCode).toBe(1);
  expect(multibyte.payload.error).toContain("65538");
  const inlineWorker = recordingAdapter([]);
  const atInline = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_WITHOUT_TASK, "--task", "b".repeat(65_536)]), repo),
    {
      agents: { fake1: inlineWorker, fake2: recordingAdapter([]) },
      stdin: async () => "continue working",
    },
  );
  expect(atInline.exitCode).toBe(0);
  const inlineState = await readRepoState(repo);
  expect(inlineState.task).toBe("b".repeat(65_536));
  expect(inlineWorker.recorded[0].prompt).toContain("b".repeat(65_536));

  const fileRepo = await newRunRepo();
  const fileText = "f".repeat(65_536);
  const fileWorker = recordingAdapter([]);
  const atFile = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", await roleTaskFile(fileText)]),
      fileRepo,
    ),
    {
      agents: { fake1: fileWorker, fake2: recordingAdapter([]) },
      stdin: async () => "continue working",
    },
  );
  expect(atFile.exitCode).toBe(0);
  expect((await readRepoState(fileRepo)).task).toBe(fileText);
  expect(fileWorker.recorded[0].prompt).toContain(fileText);

  const stdinOverRepo = await newRunRepo();
  const stdinOverPrompt = join(await createInputDir(), "role-stdin-over-prompt.md");
  await writeFile(stdinOverPrompt, "Do the work.");
  const overStdin = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", "-", "--prompt-file", stdinOverPrompt]),
      stdinOverRepo,
    ),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: async () => "o".repeat(65_537),
    },
  );
  expect(overStdin.exitCode).toBe(1);
  expect(overStdin.payload.error).toContain("--task-file");
  expect(overStdin.payload.error).toContain("65537");

  const stdinRepo = await newRunRepo();
  const stdinText = "s".repeat(65_536);
  const promptPath = join(await createInputDir(), "role-stdin-prompt.md");
  await writeFile(promptPath, "Do the work.");
  const stdinWorker = recordingAdapter([]);
  const atStdin = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_WITHOUT_TASK, "--task-file", "-", "--prompt-file", promptPath]),
      stdinRepo,
    ),
    {
      agents: { fake1: stdinWorker, fake2: recordingAdapter([]) },
      stdin: async () => stdinText,
    },
  );
  expect(atStdin.exitCode).toBe(0);
  expect((await readRepoState(stdinRepo)).task).toBe(stdinText);
  expect(stdinWorker.recorded[0].prompt).toContain(stdinText);
});

async function roleTaskFile(content) {
  const path = join(await createInputDir(), "role-task-limit.md");
  await writeFile(path, content);
  return path;
}
