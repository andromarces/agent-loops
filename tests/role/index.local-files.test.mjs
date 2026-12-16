import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
import {
  ACCEPT,
  basicDeps,
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  REPORT,
  repos,
  reviewerTurn,
  setup,
  withRepo,
  WORKER_REPLY,
} from "./helpers.mjs";
import { exists } from "../fs-helpers.mjs";
import { cleanRepoGit, createLinkedWithEnv, createLinkedWorkTree } from "../git-helpers.mjs";

// Answers `git` from memory for the reads that no case here asserts (see `cutRoleReads`). The copy's
// own reads reach the real `execa`, and so does every other command.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) => {
      const answer =
        gitDouble.answer && command === "git" ? gitDouble.answer(command, args, options) : null;
      return answer ?? real.execa(command, args, options);
    },
  };
});

// The Git reads that no case here asserts: the shared Git, lockfile, snapshot, and branch reads.
// Every other command, the copy's own reads included, passes through to the real `execa`.
const ROLE_READS = new Set([
  '["rev-parse","--is-inside-work-tree"]',
  '["rev-parse","--verify","-q","HEAD"]',
  '["symbolic-ref","--short","-q","HEAD"]',
  '["status","--porcelain=v1","-z","--untracked-files=all"]',
  '["ls-files","--stage","-z"]',
  '["ls-files","-z","--cached","--others","--exclude-standard"]',
  '["config","-z","--list","--show-scope"]',
  '["config","--get","branch.main.remote"]',
  '["remote","get-url","origin"]',
]);

/**
 * Answers the role-level reads from memory and passes every other command to real `git`. Each case
 * still copies from its own real linked work tree, so the copy's reads stay real.
 */
function cutRoleReads(command, args, options) {
  if (!ROLE_READS.has(JSON.stringify(args))) return undefined;
  return cleanRepoGit(command, args, options);
}

// A path as Git prints it: absolute, with `/` separators.
const gitPath = (path) => resolve(path).replaceAll("\\", "/");

// True when `child` is `parent` or inside it, by the same rule the copy uses.
function isInsideByText(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Answers the three work tree location reads for a case that runs against one linked work tree:
 * `show-toplevel` is the tree that holds `cwd`, `git-common-dir` is `main/.git`, and the list holds
 * `main` then `linked`. Every other call goes to `cutRoleReads`. Only the path field of each list
 * record is emitted, because no read in this file uses its HEAD, branch, or lock field.
 */
function linkedTreeReads({ main, linked }) {
  const trees = [resolve(main), resolve(linked)];
  const common = `${gitPath(main)}/.git`;
  const list = `worktree ${gitPath(main)}\0\0worktree ${gitPath(linked)}\0\0`;
  return (command, args, options) => {
    if (command !== "git") return cutRoleReads(command, args, options);
    const cwd = resolve(options.cwd);
    if (!trees.some((tree) => isInsideByText(tree, cwd))) {
      return cutRoleReads(command, args, options);
    }
    // execa strips one final newline unless `stripFinalNewline` is false.
    const text = (stdout) => ({
      exitCode: 0,
      stdout: options?.stripFinalNewline === false ? stdout : stdout.replace(/\r?\n$/, ""),
      stderr: "",
    });
    switch (JSON.stringify(args)) {
      case '["rev-parse","--show-toplevel"]': {
        const tree = trees.find((candidate) => isInsideByText(candidate, cwd));
        return text(`${gitPath(tree)}\n`);
      }
      case '["rev-parse","--git-common-dir"]':
        return text(`${common}\n`);
      case '["worktree","list","--porcelain","-z"]':
        return text(list);
      default:
        return cutRoleReads(command, args, options);
    }
  };
}

beforeEach(() => {
  gitDouble.answer = cutRoleReads;
});

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

const SECRET = "TOKEN-VALUE-MUST-NOT-APPEAR";

// Process: the copy's own reads must match what Git reports for the linked work tree.
const linkedWithEnv = () => createLinkedWithEnv(SECRET, repos);

// Usefulness: verifies acceptance 1 — an init on a linked work tree copies the
// file before the first child turn, and names it, with no content, in the
// envelope. The adapter reads the file inside the turn to prove the order.
// Not redundant: it runs the interactive init and reads the file inside the first child turn. The lib tests call the copy directly.
test("init copies a local file before the first child turn and names it in the envelope", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  let presentInTurn = null;
  const deps = basicDeps();
  deps.agents.fake1.run = async () => {
    presentInTurn = await exists(join(linked, ".env"));
    return "Conclusion: done\nWhy: ok\nBlockers: none";
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), deps);

  expect(result.exitCode).toBe(0);
  expect(presentInTurn).toBe(true);
  expect(result.payload.localFiles).toEqual({ copied: [".env"], existing: [], skipped: [] });
  expect(JSON.stringify(result.payload)).not.toContain(SECRET);
  expect(JSON.stringify(await readRepoState(linked))).not.toContain(SECRET);
});

// Usefulness: verifies acceptance 4 — the opt-out copies nothing, adds no
// envelope key, and is recorded as the run's setting.
// Not redundant: it passes the opt-out flag on the interactive path and reads the state file. The CLI tests use the headless path.
test("--no-copy-local-files copies nothing and records the setting", async () => {
  await setup();
  const { linked } = await linkedWithEnv();

  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--no-copy-local-files"]), linked),
    basicDeps(),
  );

  expect(result.exitCode).toBe(0);
  expect(await exists(join(linked, ".env"))).toBe(false);
  expect(result.payload).not.toHaveProperty("localFiles");
  expect((await readRepoState(linked)).copyLocalFiles).toBe(false);
});

// Usefulness: verifies the opt-out is an init field — a later call that sets it
// on a run that copied is refused, like every other init field.
// Not redundant: it is the refusal of a later call. The next test is the accepted repeat.
test("a later call cannot turn the copy off", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--no-copy-local-files"]), linked),
    basicDeps(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--no-copy-local-files cannot be changed after init");
});

// Usefulness: verifies a later call that repeats the opt-out of a run that
// opted out is accepted, the same as a repeated matching init field.
// Not redundant: it is the accepted repeat. The refusal test above would still pass if every later call that carries the flag were refused.
test("a later call may repeat the opt-out of an opted-out run", async () => {
  const linked = await newCleanRunRepo(gitDouble);
  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--no-copy-local-files"]), linked),
    basicDeps(),
  );

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--no-copy-local-files"]), linked),
    basicDeps(),
  );

  expect(result.exitCode).toBe(0);
});

// Usefulness: verifies the main work tree as --cwd copies nothing, adds no
// envelope key, and changes no file.
// Not redundant: it runs the init in the main work tree through the role path. The lib test calls the copy directly.
test("init in the main work tree copies nothing and reports nothing", async () => {
  const repo = await newRunRepo();
  await writeFile(join(repo, ".git", "info", "exclude"), ".env\n");
  await writeFile(join(repo, ".env"), "A=1\n");

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );

  expect(result.exitCode).toBe(0);
  expect(result.payload).not.toHaveProperty("localFiles");
  expect(await readFile(join(repo, ".env"), "utf8")).toBe("A=1\n");
});

// Usefulness: verifies the transcript records the copied and skipped names and
// never a file's content.
// Not redundant: it reads the transcript file. The envelope test does not.
test("the transcript records names only", async () => {
  await setup();
  const { base, linked } = await linkedWithEnv();
  const transcript = join(base, "transcript.jsonl");

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--transcript", transcript]), linked),
    basicDeps(),
  );

  const text = await readFile(transcript, "utf8");
  expect(text).toContain('"type":"local-files"');
  expect(text).toContain(".env");
  expect(text).not.toContain(SECRET);
});

// Usefulness: verifies a refused init (missing worker) copies nothing, so a
// rejected init leaves the work tree as it was.
// Not redundant: it runs an init that is refused. The other role tests run accepted inits.
test("a refused init copies nothing", async () => {
  await setup();
  const { linked } = await linkedWithEnv();

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--task", "x", "--parent-session", "p"]), linked),
    basicDeps(),
  );

  expect(result.exitCode).toBe(1);
  expect(await exists(join(linked, ".env"))).toBe(false);
});

const dispatchAgain = (linked) =>
  executeRoleCommand(withRepo(dispatchArgv([]), linked), basicDeps());

// Usefulness: verifies acceptance 2 — a local file that changed in the main work tree after init
// is named in the next dispatch envelope, with no content.
// Not redundant: no other test dispatches a second time after the main copy changed.
test("a later dispatch names a local file that changed in the main work tree", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  await writeFile(join(main, ".env"), "KEY=CHANGED-VALUE-MUST-NOT-APPEAR\n");

  const result = await dispatchAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "source" }]);
  expect(JSON.stringify(result.payload).includes("CHANGED-VALUE-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies acceptance 1 of issue #1504 — a copied source that a worker turn
// changes is named on that turn's envelope, by path only, with no content in the envelope or a
// log line.
// Not redundant: no other test writes the main work tree inside a turn window.
test("a worker turn that changes a copied source names the path on its envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  const deps = basicDeps();
  deps.agents.fake1.run = async () => {
    await writeFile(join(main, ".env"), "KEY=TURN-WRITE-MUST-NOT-APPEAR\n");
    return WORKER_REPLY;
  };
  const lines = [];
  const capture = (...args) => lines.push(args.map(String).join(" "));
  const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  let result;
  try {
    result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), deps);
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }

  expect(result.exitCode).toBe(0);
  expect(result.payload.localSourceChangedInTurn).toEqual([".env"]);
  const envelope = JSON.stringify(result.payload);
  expect(envelope.includes("TURN-WRITE-MUST-NOT-APPEAR")).toBe(false);
  for (const line of lines) {
    expect(line.includes("TURN-WRITE-MUST-NOT-APPEAR")).toBe(false);
  }
});

// Usefulness: verifies acceptance 1 of issue #1504 for the reviewer turn too — a reviewer that
// changes a copied source is named on its envelope, not only a worker.
// Not redundant: the reviewer path has its own mutation check and envelope fields.
test("a reviewer turn that changes a copied source names the path on its envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  const deps = basicDeps();
  deps.agents.fake2.run = async () => {
    await writeFile(join(main, ".env"), "KEY=REVIEWER-WRITE-MUST-NOT-APPEAR\n");
    return `${REPORT}\nChecks: none\nVerdict: accept`;
  };

  const result = await reviewerTurn(linked, deps.agents);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localSourceChangedInTurn).toEqual([".env"]);
  expect(JSON.stringify(result.payload).includes("REVIEWER-WRITE-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies requirement "the after-read runs after the last child call of the
// dispatch" for a reviewer replacement — a source write in the replacement task-only turn is
// named on the success envelope.
// Not redundant: the other tests write in the first child call, before the replacement turn.
test("a source write during the replacement task turn is named on the reviewer envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  const reviewer = recordingAdapter([
    ACCEPT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return ACCEPT;
    },
    async () => {
      await writeFile(join(main, ".env"), "KEY=REPLACEMENT-WRITE-MUST-NOT-APPEAR\n");
      return "OK";
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  await reviewerTurn(linked, agents);

  const result = await reviewerTurn(linked, agents);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localSourceChangedInTurn).toEqual([".env"]);
  expect(JSON.stringify(result.payload).includes("REPLACEMENT-WRITE-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies the same after-read on the error envelope when the replacement task turn
// fails after it writes the source.
// Not redundant: the success case above returns an ok envelope through a different path.
test("a source write during a failed replacement task turn is named on the error envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  const reviewer = recordingAdapter([
    ACCEPT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return ACCEPT;
    },
    async () => {
      await writeFile(join(main, ".env"), "KEY=REPLACEMENT-FAIL-MUST-NOT-APPEAR\n");
      throw new Error("task turn failed");
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  await reviewerTurn(linked, agents);

  const result = await reviewerTurn(linked, agents);

  expect(result.exitCode).toBe(1);
  expect(result.payload.status).toBe("error");
  expect(result.payload.localSourceChangedInTurn).toEqual([".env"]);
  expect(JSON.stringify(result.payload).includes("REPLACEMENT-FAIL-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies the after-read on the cancel envelope when the replacement task turn is
// canceled after it writes the source.
// Not redundant: a cancel takes the fatal path instead of the error result path.
test("a source write during a canceled replacement task turn is named on the cancel envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  // The case asserts the source-write evidence, not a Git result, so the three work tree location
  // reads are answered from memory. The copy, tracked-name, and lock reads stay real.
  gitDouble.answer = linkedTreeReads({ main, linked });
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  const reviewer = recordingAdapter([
    ACCEPT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return ACCEPT;
    },
    async () => {
      await writeFile(join(main, ".env"), "KEY=REPLACEMENT-CANCEL-MUST-NOT-APPEAR\n");
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  await reviewerTurn(linked, agents);

  const result = await reviewerTurn(linked, agents);

  expect(result.exitCode).toBe(130);
  expect(result.payload.localSourceChangedInTurn).toEqual([".env"]);
  expect(JSON.stringify(result.payload).includes("REPLACEMENT-CANCEL-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies acceptance 2 of issue #1504 — a source that changed between two turns is
// not attributed to the next turn, which still reports the side through `localFilesDiffer`.
// Not redundant: the tests above change the source inside the turn window.
test("a copied source that changed between turns is not named on a turn envelope", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  await writeFile(join(main, ".env"), "KEY=BETWEEN-TURNS-MUST-NOT-APPEAR\n");

  const result = await dispatchAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload).not.toHaveProperty("localSourceChangedInTurn");
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "source" }]);
  expect(JSON.stringify(result.payload).includes("BETWEEN-TURNS-MUST-NOT-APPEAR")).toBe(false);
});

// Usefulness: verifies the report names the copy when only a turn changed the copy.
// Not redundant: the other side tests change the main work tree, never the copy alone.
test("a later dispatch names a local file that a turn changed in the run work tree", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  await writeFile(join(linked, ".env"), "KEY=TURN-EDIT-MUST-NOT-APPEAR\n");

  const result = await dispatchAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "copy" }]);
  expect(JSON.stringify(result.payload).includes("TURN-EDIT-MUST-NOT-APPEAR")).toBe(false);
  expect((await readFile(join(main, ".env"), "utf8")) === `KEY=${SECRET}\n`).toBe(true);
});

// Usefulness: verifies the envelope stays unchanged while every copy still equals its source.
// Not redundant: it is the no-difference case of the test above.
test("a later dispatch reports nothing while the copies equal their sources", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());

  const result = await dispatchAgain(linked);

  expect(result.payload).not.toHaveProperty("localFilesDiffer");
});

// Usefulness: verifies acceptance 3 — the init hash stays in the state file and no hash or
// content reaches an envelope or a log line.
// Not redundant: it reads the stored hash and captures both console streams around the dispatch.
test("the init hash and the copied content never reach an envelope or a log line", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  const state = await readRepoState(linked);
  const hashes = Object.values(state.localFilesCopiedSha256 ?? {});
  expect(hashes.length === 1).toBe(true);
  expect(hashes.every((hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))).toBe(
    true,
  );
  await writeFile(join(main, ".env"), "KEY=CHANGED-VALUE-MUST-NOT-APPEAR\n");
  const lines = [];
  const capture = (...args) => lines.push(args.map(String).join(" "));
  const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  let result;
  try {
    result = await dispatchAgain(linked);
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }

  const envelope = JSON.stringify(result.payload);
  expect(envelope.includes(hashes[0])).toBe(false);
  expect(envelope.includes("CHANGED-VALUE-MUST-NOT-APPEAR")).toBe(false);
  for (const line of lines) {
    expect(line.includes(hashes[0])).toBe(false);
    expect(line.includes("CHANGED-VALUE-MUST-NOT-APPEAR")).toBe(false);
  }
});

// Usefulness: verifies acceptance 3 — a copy that a turn changed is never overwritten, even when
// the main work tree changed too.
// Not redundant: it reads the copy after the dispatch that reported the difference.
test("a later dispatch never overwrites a copied file that a turn changed", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), basicDeps());
  await writeFile(join(linked, ".env"), "KEY=TURN-EDIT\n");
  await writeFile(join(main, ".env"), "KEY=MAIN-EDIT\n");

  const result = await dispatchAgain(linked);

  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "both" }]);
  expect((await readFile(join(linked, ".env"), "utf8")) === "KEY=TURN-EDIT\n").toBe(true);
});

// Usefulness: verifies a run that opted out of the copy never compares or reports files.
// Not redundant: it guards the opt-out path of the later-dispatch check.
test("a later dispatch of an opted-out run reports nothing", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--no-copy-local-files"]), linked),
    basicDeps(),
  );
  await writeFile(join(main, ".env"), "KEY=CHANGED\n");

  const result = await dispatchAgain(linked);

  expect(result.payload).not.toHaveProperty("localFilesDiffer");
});

// Usefulness: verifies acceptance 1 of issue #980 through the role init — the flag copies the
// ignored directory before the first turn, lists it in `localFiles.copied`, and stores the path
// so a later dispatch reports a changed copy in `localFilesDiffer`.
// Not redundant: the lib tests call the copy directly; this one runs the flag, the state, and the later dispatch.
test("--copy-local-path copies an ignored directory and later dispatches compare it", async () => {
  await setup();
  const { base, main, linked } = await createLinkedWorkTree({ ignore: ["specs/"] });
  repos.push(base);
  await mkdir(join(main, "specs"), { recursive: true });
  await writeFile(join(main, "specs", "api.json"), "{}\n");

  const init = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--copy-local-path", "specs"]), linked),
    basicDeps(),
  );

  expect(init.exitCode).toBe(0);
  expect(init.payload.localFiles.copied).toEqual(["specs/api.json"]);
  expect((await readRepoState(linked)).copyLocalPaths).toEqual(["specs"]);

  await writeFile(join(main, "specs", "api.json"), '{"v":2}\n');
  const later = await executeRoleCommand(
    withRepo(dispatchArgv(["--copy-local-path", "specs"]), linked),
    basicDeps(),
  );

  expect(later.exitCode).toBe(0);
  expect(later.payload.localFilesDiffer).toEqual([{ path: "specs/api.json", changed: "source" }]);
});

// Usefulness: verifies acceptance 2 of issue #980 — a tracked, absolute, or outside path is
// refused at init and no run state is written.
// Not redundant: it covers the refusal on the role path, including the error envelope.
test.each([["init.txt"], ["../outside"]])(
  "--copy-local-path %s is refused at init and leaves no run",
  async (path) => {
    await setup();
    const { linked } = await linkedWithEnv();

    const result = await executeRoleCommand(
      withRepo(dispatchArgv([...INIT_OVERRIDES, "--copy-local-path", path]), linked),
      basicDeps(),
    );

    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain("--copy-local-path");
    await expect(readRepoState(linked)).rejects.toThrow();
  },
);

// Usefulness: verifies the extra paths are an init field — a later call that names other paths
// is refused, and the flag cannot join the opt-out.
// Not redundant: it covers the change refusal and the conflict, which the copy test does not.
test("--copy-local-path is fixed at init and conflicts with --no-copy-local-files", async () => {
  await setup();
  const { base, main, linked } = await createLinkedWorkTree({ ignore: ["specs/"] });
  repos.push(base);
  await mkdir(join(main, "specs"), { recursive: true });
  await writeFile(join(main, "specs", "api.json"), "{}\n");
  const conflict = await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_OVERRIDES, "--copy-local-path", "specs", "--no-copy-local-files"]),
      linked,
    ),
    basicDeps(),
  );
  expect(conflict.exitCode).toBe(1);
  expect(conflict.payload.error).toContain("--no-copy-local-files");

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--copy-local-path", "specs"]), linked),
    basicDeps(),
  );
  const changed = await executeRoleCommand(
    withRepo(dispatchArgv(["--copy-local-path", "other"]), linked),
    basicDeps(),
  );

  expect(changed.exitCode).toBe(1);
  expect(changed.payload.error).toContain("--copy-local-path cannot be changed after init");
});

// Usefulness: verifies every init refusal of `--copy-local-path` happens before a state file is
// written or a child spawns: an untracked unignored path, a link out of the tree, and a tracked path
// with `--cwd` as the main work tree.
// Not redundant: the lib tests call the copy directly; this one proves the role init order.
test.each([
  ["an unignored path", "notes", "linked", "not ignored"],
  ["a link out of the tree", "escape", "linked", "link"],
  ["a tracked path in the main work tree", "init.txt", "main", "tracked"],
])("--copy-local-path %s is refused before any state or child", async (_n, path, cwdIs, text) => {
  await setup();
  const { base, main, linked } = await createLinkedWorkTree({ ignore: ["escape/"] });
  repos.push(base);
  await mkdir(join(main, "notes"), { recursive: true });
  await writeFile(join(main, "notes", "a.md"), "x\n");
  await mkdir(join(base, "outside"), { recursive: true });
  await symlink(
    join(base, "outside"),
    join(main, "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const deps = basicDeps();
  let spawned = false;
  deps.agents.fake1.run = async () => {
    spawned = true;
    return "Conclusion: done\nWhy: ok\nBlockers: none";
  };
  const cwd = cwdIs === "main" ? main : linked;

  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--copy-local-path", path]), cwd),
    deps,
  );

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--copy-local-path");
  expect(result.payload.error).toContain(text);
  expect(spawned).toBe(false);
  await expect(readRepoState(cwd)).rejects.toThrow();
});

const abortRun = (linked) =>
  executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "stop"], linked));

const initAgain = (linked, deps = basicDeps()) =>
  executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), linked), deps);

const refreshOp = (linked, path) =>
  executeRoleCommand(
    withRepo(
      ["refresh-local", "--cwd", "<repo>", "--parent-session", "parent-sess-1", "--path", path],
      linked,
    ),
  );

// Usefulness: verifies acceptance 1 of issue #2409 — after an abort, a second init in the same
// work tree reports the earlier copy as existing and keeps a refused path in skipped.
// Not redundant: no other test runs two inits in one work tree with an abort between them.
test("a second init separates existing files from refused files", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await writeFile(join(main, "CLAUDE.md"), "not ignored\n");
  const first = await initAgain(linked);
  expect(first.payload.localFiles).toEqual({
    copied: [".env"],
    existing: [],
    skipped: ["CLAUDE.md"],
  });
  await abortRun(linked);

  const second = await initAgain(linked);

  expect(second.exitCode).toBe(0);
  expect(second.payload.localFiles).toEqual({
    copied: [],
    existing: [".env"],
    skipped: ["CLAUDE.md"],
  });
  expect(await readFile(join(linked, ".env"), "utf8")).toBe(`KEY=${SECRET}\n`);
});

// Usefulness: verifies acceptance 2 of issue #2409 and the adoption rule for a changed source:
// the second init reports `source`, a later dispatch still reports it, refresh-local works, and
// the next dispatch reports nothing.
// Not redundant: it follows the path from adoption through the refresh to the cleared report.
test("a changed source of an existing copy is reported, refreshed, and cleared", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await initAgain(linked);
  const oldHash = (await readRepoState(linked)).localFilesCopiedSha256[".env"];
  await writeFile(join(main, ".env"), "KEY=CHANGED-MUST-NOT-APPEAR\n");
  await abortRun(linked);

  const second = await initAgain(linked);

  expect(second.payload.localFiles).toEqual({ copied: [], existing: [".env"], skipped: [] });
  expect(second.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "source" }]);
  expect(JSON.stringify(second.payload)).not.toContain("CHANGED-MUST-NOT-APPEAR");
  expect(JSON.stringify(second.payload)).not.toContain(oldHash);
  expect((await dispatchAgain(linked)).payload.localFilesDiffer).toEqual([
    { path: ".env", changed: "source" },
  ]);

  const refreshed = await refreshOp(linked, ".env");

  expect(refreshed.exitCode).toBe(0);
  expect(await readFile(join(linked, ".env"), "utf8")).toBe("KEY=CHANGED-MUST-NOT-APPEAR\n");
  expect((await dispatchAgain(linked)).payload).not.toHaveProperty("localFilesDiffer");
});

// Usefulness: verifies the third adoption rule for a copy changed by hand: one `unknown` on
// init, nothing later, unchanged bytes and mode, and a refused refresh.
// Not redundant: the other adoption tests change the source or the previous state, never the copy.
test("a hand-changed copy is reported once as unknown and stays unchanged", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  await initAgain(linked);
  const copy = join(linked, ".env");
  await writeFile(copy, "KEY=HAND-EDIT-MUST-NOT-APPEAR\n");
  await chmod(copy, 0o640);
  const before = await stat(copy);
  await abortRun(linked);

  const second = await initAgain(linked);

  expect(second.payload.localFiles).toEqual({ copied: [], existing: [".env"], skipped: [] });
  expect(second.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "unknown" }]);
  const after = await stat(copy);
  expect(after.mode).toBe(before.mode);
  expect(await readFile(copy, "utf8")).toBe("KEY=HAND-EDIT-MUST-NOT-APPEAR\n");
  expect((await dispatchAgain(linked)).payload).not.toHaveProperty("localFilesDiffer");

  const refused = await refreshOp(linked, ".env");

  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("did not copy or adopt");
});

// Usefulness: verifies the first adoption rule for a file that was there before any run: equal
// content is adopted with its hash and reported as no difference.
// Not redundant: every other case has a previous run state, and this one has none.
test("a file present before any run is adopted when it equals the source", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  await writeFile(join(linked, ".env"), `KEY=${SECRET}\n`);

  const result = await initAgain(linked);

  expect(result.payload.localFiles).toEqual({ copied: [], existing: [".env"], skipped: [] });
  expect(result.payload).not.toHaveProperty("localFilesDiffer");
  const state = await readRepoState(linked);
  expect(state.localFilesCopied).toEqual([".env"]);
  expect(state.localFilesCopiedSha256[".env"]).toMatch(/^[0-9a-f]{64}$/);
});

// Usefulness: verifies the third adoption rule for a file present before any run, with no
// previous hash: different content is reported `unknown` and is not tracked.
// Not redundant: it is the differing counterpart of the equal case above.
test("a file present before any run is reported unknown when it differs", async () => {
  await setup();
  const { linked } = await linkedWithEnv();
  await writeFile(join(linked, ".env"), "KEY=OTHER\n");

  const result = await initAgain(linked);

  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "unknown" }]);
  expect((await readRepoState(linked)).localFilesCopied).toEqual([]);
});

// Usefulness: verifies a legacy or malformed previous hash gives `unknown` and no throw.
// Not redundant: it is the fail-closed input that a valid state never holds.
test.each([
  ["a legacy state", () => ({})],
  ["a malformed hash", () => ({ ".env": "not-a-hash" })],
])("%s gives unknown for an existing copy", async (_label, hashes) => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await initAgain(linked);
  await writeFile(join(main, ".env"), "KEY=CHANGED\n");
  await abortRun(linked);
  const file = statePaths({ cwd: linked }).stateFile;
  const state = await readRepoState(linked);
  state.localFilesCopiedSha256 = hashes();
  await writeFile(file, JSON.stringify(state));

  const result = await initAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "unknown" }]);
});

// Usefulness: verifies a failed read of one existing file gives `unknown` for it only, and the
// hash of a file that this init copied is kept.
// Not redundant: the other cases fail no read, and this one has a copy beside it.
test("a failed read of one existing file keeps a copied hash", async () => {
  await setup();
  const { base, main, linked } = await createLinkedWorkTree({ ignore: [".env", ".envrc"] });
  repos.push(base);
  await writeFile(join(main, ".env"), "a\n");
  await writeFile(join(main, ".envrc"), "b\n");
  // Over the size cap, so the guarded read of the copy is not comparable.
  await writeFile(join(linked, ".env"), Buffer.alloc(1024 * 1024 + 1));

  const result = await initAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localFiles).toEqual({
    copied: [".envrc"],
    existing: [".env"],
    skipped: [],
  });
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "unknown" }]);
  const state = await readRepoState(linked);
  expect(state.localFilesCopied).toEqual([".envrc"]);
  expect(state.localFilesCopiedSha256[".envrc"]).toMatch(/^[0-9a-f]{64}$/);
  expect(state.localFilesCopiedSha256).not.toHaveProperty(".env");
});

// Usefulness: verifies more than 20 `unknown` paths all appear on the init envelope, with no cap.
// Not redundant: the 20-entry cap is asserted on a later dispatch elsewhere.
test("more than 20 unknown paths all appear on the init envelope", async () => {
  await setup();
  const { base, main, linked } = await createLinkedWorkTree({ ignore: [".claude/"] });
  repos.push(base);
  await mkdir(join(main, ".claude"));
  await mkdir(join(linked, ".claude"));
  for (let i = 0; i < 21; i += 1) {
    const name = `.claude/f${String(i).padStart(2, "0")}.json`;
    await writeFile(join(main, name), `main-${i}\n`);
    await writeFile(join(linked, name), `linked-${i}\n`);
  }

  const result = await initAgain(linked);

  expect(result.exitCode).toBe(0);
  expect(result.payload.localFiles.existing).toHaveLength(21);
  expect(result.payload.localFilesDiffer).toHaveLength(21);
  expect(result.payload.localFilesDiffer.every((entry) => entry.changed === "unknown")).toBe(true);
});

// Usefulness: verifies the failed-first-turn init envelope carries `localFiles` and
// `localFilesDiffer`.
// Not redundant: it reads the error path of the init, which the success tests never do.
test("a failed first turn init envelope carries the existing fields", async () => {
  await setup();
  const { main, linked } = await linkedWithEnv();
  await initAgain(linked);
  await writeFile(join(main, ".env"), "KEY=CHANGED\n");
  await abortRun(linked);
  const deps = basicDeps();
  deps.agents.fake1.run = async () => {
    throw new Error("boom");
  };

  const result = await initAgain(linked, deps);

  expect(result.exitCode).toBe(1);
  expect(result.payload.localFiles).toEqual({ copied: [], existing: [".env"], skipped: [] });
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "source" }]);
});

// Usefulness: verifies the init envelope, the `local-files` event, and the log name paths only,
// with no hash and no content.
// Not redundant: the existing no-hash test reads a later dispatch, not the init that adopts.
test("the adopted init reports no hash and no content", async () => {
  await setup();
  const { base, main, linked } = await linkedWithEnv();
  await initAgain(linked);
  const oldHash = (await readRepoState(linked)).localFilesCopiedSha256[".env"];
  await writeFile(join(main, ".env"), "KEY=ADOPTED-MUST-NOT-APPEAR\n");
  await abortRun(linked);
  const transcript = join(base, "transcript.jsonl");
  const lines = [];
  const capture = (...args) => lines.push(args.map(String).join(" "));
  const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  let result;
  try {
    result = await executeRoleCommand(
      withRepo(dispatchArgv([...INIT_OVERRIDES, "--transcript", transcript]), linked),
      basicDeps(),
    );
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }

  expect(result.payload.localFiles.existing).toEqual([".env"]);
  expect(result.payload.localFilesDiffer).toEqual([{ path: ".env", changed: "source" }]);
  const newContent = "KEY=ADOPTED-MUST-NOT-APPEAR\n";
  const newHash = createHash("sha256").update(newContent).digest("hex");
  const envelope = JSON.stringify(result.payload);
  const event = await readFile(transcript, "utf8");
  for (const text of [envelope, event, ...lines]) {
    for (const hidden of [oldHash, newHash, SECRET, "ADOPTED-MUST-NOT-APPEAR"]) {
      expect(text.includes(hidden)).toBe(false);
    }
  }
  expect(event).toContain('"type":"local-files"');
  expect(event).toContain(".env");
});
