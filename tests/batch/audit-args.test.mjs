import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { parseAuditArgs, prepareAudit } from "../../src/batch/audit-args.mjs";
import { parseBatchArgs } from "../../src/batch/args.mjs";
import { git } from "../../src/batch/git.mjs";
import { canonicalPath } from "../../src/lib/canonical-path.mjs";
import { parseFlags } from "../../src/lib/args.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const roots = [];
const repos = [];

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  for (const repo of repos.splice(0)) await removePath(repo);
});

/** Runs `parse`, then returns the stderr lines it logged. */
function warningsFrom(parse) {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    parse();
    return spy.mock.calls.map((call) => String(call[0]));
  } finally {
    spy.mockRestore();
  }
}

// Usefulness: a refusal before the store exists is a usage error, not a partial audit.
test("audit arguments require two reviewers and one worker", () => {
  const base = ["--repo", ".", "--reviewer", "claude", "--reviewer", "agy", "--worker", "codex"];
  expect(parseAuditArgs(base).reviewers).toHaveLength(2);
  expect(() =>
    parseAuditArgs(["--repo", ".", "--reviewer", "claude", "--worker", "codex"]),
  ).toThrow("At least two --reviewer entries are required.");
  expect(() =>
    parseAuditArgs(["--repo", ".", "--reviewer", "claude", "--reviewer", "agy"]),
  ).toThrow("Missing required --worker.");
  expect(warningsFrom(() => parseAuditArgs([...base, "--reviewer-model", "x"]))).toEqual([
    expect.stringContaining("Unknown reviewer model: x"),
  ]);
  expect(() => parseAuditArgs(["--repo", ".", "--reviewer-model", "x"])).toThrow(
    "--reviewer-model requires a preceding --reviewer.",
  );
  expect(() => parseAuditArgs([...base, "--reviewer-sandbox", "read-only"])).toThrow(
    "--reviewer-sandbox requires every --reviewer to be codex.",
  );
  expect(() =>
    parseAuditArgs([
      "--repo",
      ".",
      "--reviewer",
      "claude",
      "--reviewer",
      "claude",
      "--worker",
      "codex",
    ]),
  ).toThrow("Duplicate reviewer settings: claude.");
});

// Usefulness: an inline value on the sandbox alias is refused before the sandbox conflict.
test("an inline value on the sandbox alias wins over a conflict", () => {
  const base = ["--repo", ".", "--reviewer", "codex", "--reviewer", "codex", "--worker", "codex"];
  expect(() =>
    parseAuditArgs([...base, "--reviewer-sandbox", "read-only", "--reviewer-workspace-write=true"]),
  ).toThrow("--reviewer-workspace-write does not take a value.");
});

// Usefulness: the audit alias conflict names the later mode, matching the headless parser (issue #1837).
test("the audit sandbox alias conflict names the later mode", () => {
  const base = ["--repo", ".", "--reviewer", "codex", "--reviewer", "codex", "--worker", "codex"];
  expect(() =>
    parseAuditArgs([...base, "--reviewer-workspace-write", "--reviewer-sandbox", "read-only"]),
  ).toThrow("--reviewer-workspace-write conflicts with --reviewer-sandbox read-only.");
});

// Usefulness: one conflict text from all three parsers stops a caller reading a different mode (#1837).
test("all three parsers name the same mode in the alias conflict", () => {
  const argv = ["--reviewer-workspace-write", "--reviewer-sandbox", "read-only"];
  const textOf = (run) => {
    try {
      run();
      return null;
    } catch (err) {
      return err.message;
    }
  };
  const lib = textOf(() =>
    parseFlags(argv, { reviewerSandbox: null }, { roleFlagMap: {}, onFlag: () => false }),
  );
  const batch = textOf(() => parseBatchArgs(argv));
  const audit = textOf(() => parseAuditArgs(argv));
  expect(audit).toBe("--reviewer-workspace-write conflicts with --reviewer-sandbox read-only.");
  expect(batch).toBe(audit);
  expect(lib).toBe(audit);
});

// Usefulness: the operator focus is one text source.
// A blank text cannot become a reviewer goal, so the refusal happens before a store, work tree,
// or child exists (issue #1750).
test("focus flags are mutually exclusive and refuse blank text", () => {
  const base = ["--repo", ".", "--reviewer", "claude", "--reviewer", "agy", "--worker", "codex"];
  expect(parseAuditArgs([...base, "--focus", "check cleanup"]).focus).toBe("check cleanup");
  expect(parseAuditArgs([...base, "--focus-file", "focus.txt"]).focusFile).toBe("focus.txt");
  expect(() => parseAuditArgs([...base, "--focus", "a", "--focus-file", "focus.txt"])).toThrow(
    "--focus and --focus-file cannot be combined.",
  );
  expect(() => parseAuditArgs([...base, "--focus", "   "])).toThrow("--focus must not be empty.");
});

// Usefulness: a focus file that holds no text gives the reviewers no goal.
// The start is refused before any store, work tree, or child exists (issue #1750).
test("a blank focus file is refused and a file supplies the focus text", async () => {
  const main = await createTempRepo();
  repos.push(main);
  const remote = `${main}-remote`;
  repos.push(remote);
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], main)).stdout;
  await execa("git", ["init", "--bare", remote]);
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  const dir = await mkdtemp(join(tmpdir(), "audit-focus-"));
  roots.push(dir);
  const blank = join(dir, "blank.txt");
  await writeFile(blank, " \n\t\n");
  const full = join(dir, "focus.txt");
  await writeFile(full, "Check outdated direct dependencies\n");
  const options = {
    id: "20260101-000000-test",
    repo: main,
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: "codex",
    workerModel: null,
    workerEffort: null,
    base,
    workTreeRoot: dir,
    setupCmd: null,
    setupTimeout: 600,
    timeout: null,
    reviewerSandbox: null,
    focus: null,
    focusFile: blank,
  };

  await expect(prepareAudit(options)).rejects.toThrow("--focus-file must not be empty.");

  const prepared = await prepareAudit({ ...options, focusFile: full });
  expect(prepared.focus).toBe("Check outdated direct dependencies");
});

// Usefulness: the default runner returns an object, so prepareAudit must read its stdout to refuse (issue #1758).
test("prepareAudit refuses a work-tree root inside a Git work tree through the rev-parse answer", async () => {
  const top = await mkdtemp(join(tmpdir(), "audit-git-top-"));
  roots.push(top);
  const repo = await mkdtemp(join(tmpdir(), "audit-git-repo-"));
  roots.push(repo);
  const workTreeRoot = join(top, "nested");
  await mkdir(workTreeRoot);
  const gitRun = async (args) => {
    const result = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (args[0] === "worktree") return { ...result, stdout: `worktree ${repo}\0` };
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { ...result, stdout: top };
    }
    if (args[0] === "rev-parse") return { ...result, stdout: "abc123" };
    throw new Error(`Unexpected git call: ${args.join(" ")}`);
  };

  await expect(
    prepareAudit(
      {
        id: "20260101-000000-test",
        repo,
        reviewers: [
          { kind: "claude", model: null, effort: null },
          { kind: "agy", model: null, effort: null },
        ],
        worker: "codex",
        workerModel: null,
        workerEffort: null,
        base: "main",
        workTreeRoot,
        setupCmd: null,
        setupTimeout: 600,
        timeout: null,
        reviewerSandbox: null,
      },
      { gitRun },
    ),
  ).rejects.toThrow("The work-tree root must lie outside every Git work tree.");
});

// Usefulness: the audit freezes one revision.
// It refuses a base that has no remote ref, so no reviewer can audit a moving branch.
test("prepare resolves the frozen revision and refuses a missing base", async () => {
  const main = await createTempRepo();
  repos.push(main);
  const remote = `${main}-remote`;
  repos.push(remote);
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], main)).stdout;
  await execa("git", ["init", "--bare", remote]);
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: main,
  });
  const head = (await git(["rev-parse", "HEAD"], main)).stdout;
  const root = await mkdtemp(join(tmpdir(), "audit-root-"));
  roots.push(root);
  const prepared = await prepareAudit({
    id: "20260101-000000-test",
    repo: main,
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: "codex",
    workerModel: null,
    workerEffort: null,
    base,
    workTreeRoot: root,
    setupCmd: null,
    setupTimeout: 600,
    timeout: null,
    reviewerSandbox: null,
  });
  expect(prepared.revision).toBe(head);
  await expect(
    prepareAudit({
      id: "20260101-000000-test",
      repo: main,
      reviewers: [
        { kind: "claude", model: null, effort: null },
        { kind: "agy", model: null, effort: null },
      ],
      worker: "codex",
      workerModel: null,
      workerEffort: null,
      base: "no-such-base",
      workTreeRoot: root,
      setupCmd: null,
      setupTimeout: 600,
      timeout: null,
      reviewerSandbox: null,
    }),
  ).rejects.toThrow(/has no refs\/remotes\/origin\/no-such-base/);
});

// Usefulness: a repeated worker flag with a different value is refused, not silently overwritten.
test("a repeated worker flag with a conflicting value is a usage error", () => {
  expect(() =>
    parseAuditArgs([
      "--repo",
      ".",
      "--reviewer",
      "claude",
      "--reviewer",
      "agy",
      "--worker",
      "codex",
      "--worker",
      "claude",
    ]),
  ).toThrow("--worker conflicts with an earlier value.");
});

// Usefulness: verifies an audit start names an old Git and keeps every other list refusal (#2545).
// A timed-out list with exit 129 names the timeout and reads no Git version (#2640).
// Not redundant: the audit runner returns objects, so its errors differ from the batch reader.
test.each([
  [
    129,
    "2.25.1",
    false,
    "git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.25.1",
  ],
  [129, "2.36.0", false, "--repo is not a Git work tree: fatal: simulated failure"],
  [128, "2.25.1", false, "--repo is not a Git work tree: fatal: simulated failure"],
  [129, "2.25.1", true, "The work tree list read of --repo timed out."],
])(
  "an audit work tree list exit %i on Git %s, timed out %s",
  async (exitCode, version, timedOut, message) => {
    const calls = [];
    const gitRun = async (args) => {
      calls.push(args[0]);
      return args[0] === "version"
        ? { exitCode: 0, stdout: `git version ${version}\n`, stderr: "" }
        : { exitCode, stdout: "", stderr: "fatal: simulated failure", timedOut };
    };

    await expect(prepareAudit({ repo: "." }, { gitRun })).rejects.toMatchObject({
      message,
      usage: true,
    });
    if (timedOut) expect(calls).toEqual(["worktree"]);
  },
);

/** An audit prepared through an in-process Git runner, with `late` replies by command name. */
async function auditWith(late = {}) {
  const repo = await canonicalPath(await mkdtemp(join(tmpdir(), "audit-read-repo-")));
  roots.push(repo);
  const good = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  const replies = {
    worktree: { stdout: `worktree ${repo}\0` },
    "symbolic-ref": { stdout: "origin/trunk" },
    "rev-parse": { stdout: "a".repeat(40) },
  };
  return prepareAudit(
    {
      repo,
      reviewers: [
        { kind: "claude", model: null, effort: null },
        { kind: "agy", model: null, effort: null },
      ],
      worker: "codex",
    },
    {
      gitRun: async (command) => {
        if (command[1] === "--show-toplevel") return good;
        return { ...good, ...replies[command[0]], ...late[command[0]] };
      },
    },
  );
}

// Usefulness: issue #2614 refuses an audit start on a timed-out work tree list, default-branch, or
// revision read, also with exit 0 and a usable answer. Issue #2640 names the timeout of the list
// read, also with stderr and a nonzero exit.
test.each([
  ["worktree", { timedOut: true }, "The work tree list read of --repo timed out."],
  [
    "worktree",
    { timedOut: true, exitCode: 128, stderr: "fatal: injected" },
    "The work tree list read of --repo timed out.",
  ],
  [
    "symbolic-ref",
    { timedOut: true },
    "The default base read of refs/remotes/origin/HEAD failed: git symbolic-ref failed: timed out",
  ],
  [
    "symbolic-ref",
    { timedOut: true, exitCode: 1 },
    "The default base read of refs/remotes/origin/HEAD failed: git symbolic-ref failed: timed out",
  ],
  [
    "symbolic-ref",
    { exitCode: 128, stdout: "", stderr: "fatal: injected" },
    "The default base read of refs/remotes/origin/HEAD failed: fatal: injected",
  ],
  [
    "symbolic-ref",
    { exitCode: undefined, stdout: "" },
    "The default base read of refs/remotes/origin/HEAD failed: exit undefined",
  ],
  [
    "rev-parse",
    { timedOut: true },
    "The base read of refs/remotes/origin/trunk failed: git rev-parse failed: timed out",
  ],
])("an audit refuses a failed %s read, %o", async (command, reply, message) => {
  await expect(auditWith({ [command]: reply })).rejects.toMatchObject({ message, usage: true });
});

// Usefulness: issue #2614 keeps the named default branch, and `main` when a completed read reports
// no symbolic `refs/remotes/origin/HEAD`.
test("a completed default-branch read selects the audit base", async () => {
  await expect(auditWith()).resolves.toMatchObject({ base: "trunk" });
  await expect(auditWith({ "symbolic-ref": { exitCode: 1, stdout: "" } })).resolves.toMatchObject({
    base: "main",
  });
});

// Issue #2662: a canceled preflight read refuses and names the cancel. The timeout cases differ.
test.each([
  ["symbolic-ref", "The default base read of refs/remotes/origin/HEAD failed: canceled"],
  ["worktree", "--repo is not a Git work tree: canceled"],
])("a canceled %s read refuses the audit start", async (command, message) => {
  await expect(auditWith({ [command]: { isCanceled: true, stdout: "" } })).rejects.toMatchObject({
    message,
    usage: true,
  });
});

// Issue #2662: a canceled top read is no answer. No other test cancels the root check.
test("a canceled work tree top read does not refuse the audit root", async () => {
  const repo = await canonicalPath(await mkdtemp(join(tmpdir(), "audit-cancel-repo-")));
  const top = await mkdtemp(join(tmpdir(), "audit-cancel-top-"));
  roots.push(repo, top);
  const good = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  const gitRun = async (args) => {
    if (args[0] === "worktree") return { ...good, stdout: `worktree ${repo}\0` };
    if (args[1] === "--show-toplevel") return { ...good, stdout: top, isCanceled: true };
    return { ...good, stdout: args[0] === "symbolic-ref" ? "origin/trunk" : "a".repeat(40) };
  };
  const reviewers = [{ kind: "claude", model: null, effort: null }];

  await expect(
    prepareAudit(
      { repo, reviewers, worker: "codex", workTreeRoot: join(top, "nested") },
      { gitRun },
    ),
  ).resolves.toMatchObject({ base: "trunk" });
});

// Usefulness: acceptance (ADR 0391) — focus inputs refuse over 65,536 bytes and trim at it.
test("audit focus refuses 65,537 bytes and accepts 65,536 bytes trimmed", async () => {
  const base = { repo: "/nonexistent", reviewers: [], worker: null, base: "main" };
  await expect(prepareAudit({ ...base, focus: "f".repeat(65_537) })).rejects.toThrow(
    /--focus.*65537/,
  );
  await expect(prepareAudit({ ...base, focus: "é".repeat(32_769) })).rejects.toThrow(/65538/);
  const repo = await createTempRepo();
  repos.push(repo);
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"], repo);
  const prepared = await prepareAudit({
    repo,
    base: "main",
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: "codex",
    focus: `  ${"f".repeat(65_536)}  `,
  });
  expect(prepared.focus).toBe("f".repeat(65_536));

  const dir = await mkdtemp(join(tmpdir(), "audit-focus-"));
  roots.push(dir);
  const overFile = join(dir, "over.txt");
  await writeFile(overFile, "f".repeat(65_537));
  await expect(
    prepareAudit({
      ...base,
      focusFile: overFile,
      reviewers: [
        { kind: "claude", model: null, effort: null },
        { kind: "agy", model: null, effort: null },
      ],
      worker: "codex",
    }),
  ).rejects.toThrow(/--focus-file.*65537/);
  const atFile = join(dir, "at.txt");
  await writeFile(atFile, `  ${"f".repeat(65_536)}  `);
  const preparedFile = await prepareAudit({
    repo,
    base: "main",
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: "codex",
    focusFile: atFile,
  });
  expect(preparedFile.focus).toBe("f".repeat(65_536));
});
