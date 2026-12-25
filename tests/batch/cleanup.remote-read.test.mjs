import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { cleanupLoop } from "../../src/batch/cleanup.mjs";
import { createLoopWorkTree } from "../../src/batch/git.mjs";
import { acquireClaim } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const SECRET = "user:secret";
const TOKEN = "token=secret";
const remoteRead = vi.hoisted(() => ({ stderr: "", registered: false, removals: 0 }));

// The stub keeps the remote base read failing with the current credential-bearing URL, while every
// other Git call of the cleanup checks stays real unless a case replaces it.
vi.mock("../../src/batch/git.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    fetchRemoteBranch: async () => null,
    findRegisteredWorkTrees: async (...args) =>
      remoteRead.registered
        ? { own: [{ locked: false }], reason: null }
        : real.findRegisteredWorkTrees(...args),
    removeWorkTree: async (...args) => {
      remoteRead.removals += 1;
      return real.removeWorkTree(...args);
    },
    git: async (args, cwd, options) => {
      if (args[0] === "ls-remote") {
        return { exitCode: 128, stdout: "", stderr: remoteRead.stderr, timedOut: false };
      }
      return real.git(args, cwd, options);
    },
  };
});

const REPO_KEY = "abcabcabcabc";
let repo;
let workTree;
let recorded;
let runsRoot;

beforeAll(async () => {
  const main = await createTempRepo();
  const base = (await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: main })).stdout;
  const remote = await mkdtemp(join(tmpdir(), "batch-remote-read-"));
  await execa("git", ["init", "--bare"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  const root = await mkdtemp(join(tmpdir(), "batch-remote-read-root-"));
  workTree = join(root, "issue-7");
  recorded = await createLoopWorkTree({
    repo: main,
    base,
    workTree,
    branch: "batch/b1/remote-read",
  });
  await execa("git", ["commit", "--allow-empty", "-m", "work on the issue"], { cwd: workTree });
  runsRoot = await mkdtemp(join(tmpdir(), "batch-remote-read-runs-"));
  await acquireClaim(runsRoot, REPO_KEY, 7, {
    batchId: "b1",
    repo: main,
    workTree,
    pid: process.pid,
    startTime: null,
  });
  repo = { main, remote, base, root };
});

afterAll(async () => {
  if (repo) {
    await removePath(repo.root);
    await removePath(repo.remote);
    await removePath(repo.main);
  }
  if (runsRoot) await removePath(runsRoot);
});

function runCleanup(options = {}) {
  return cleanupLoop({
    ...options,
    manifest: {
      id: "b1",
      repo: repo.main,
      repoKey: REPO_KEY,
      base: repo.base,
      workTreeRoot: repo.root,
      issues: [7],
      settings: { loops: 1, maxSteps: 10 },
    },
    loop: {
      issue: 7,
      status: "succeeded",
      pr: 5,
      workTree: recorded,
      branch: "batch/b1/remote-read",
    },
    runsRoot,
    gh: null,
  });
}

// Usefulness: a failed remote read whose stderr holds a URL with userinfo and a query token keeps
// neither secret in the reason.
test("a remote read error masks a credential-bearing URL", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/repo?${TOKEN}': The requested URL returned error: 403`;
  const result = await runCleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("the remote read failed:");
  expect(result.reason).toContain("<remote>");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect(result.reason).not.toContain("example.test");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a quoted URL whose path holds an apostrophe is masked through its closing apostrophe,
// so a query credential after the apostrophe is removed and the detail after the quote remains.
test("a remote read error masks a quoted URL with an apostrophe in its path", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/repo's-path?${TOKEN}': The requested URL returned error: 404`;
  const result = await runCleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("the remote read failed:");
  expect(result.reason).toContain("<remote>");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect(result.reason).not.toContain("example.test");
  expect(result.reason).toContain("The requested URL returned error: 404");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: the two masking inputs of the previous rule keep their exact output, so the new rule
// never leaves a credential that the previous rule removed.
for (const [name, stderr, masked] of [
  [
    "a quoted URL with a query",
    `fatal: unable to access 'https://${SECRET}@example.test/repo?${TOKEN}': The requested URL returned error: 403`,
    "fatal: unable to access '<remote>': The requested URL returned error: 403",
  ],
  [
    "a quoted URL whose path holds an apostrophe",
    `fatal: unable to access 'https://${SECRET}@example.test/repo's-path?${TOKEN}': The requested URL returned error: 404`,
    "fatal: unable to access '<remote>': The requested URL returned error: 404",
  ],
]) {
  test(`a remote read error masks ${name} as before`, async () => {
    remoteRead.stderr = stderr;
    const result = await runCleanup();
    expect(result.reason).toBe(`the remote read failed: ${masked}`);
    expect(result.reason).not.toContain(SECRET);
    expect(result.reason).not.toContain(TOKEN);
    expect((await stat(workTree)).isDirectory()).toBe(true);
  });
}

// Usefulness: two quoted URLs on one line are masked on their own, so the plain gap between them
// stays visible and neither URL leaves a credential in the reason.
test("a remote read error masks two quoted URLs and keeps the text between them", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://u:secret@a.test/x' to 'https://v:secret2@b.test/y': URL rejected: Bad path`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>' to '<remote>': URL rejected: Bad path",
  );
  expect(result.reason).not.toContain("secret");
  expect(result.reason).not.toContain("secret2");
  expect(result.reason).not.toContain("a.test");
  expect(result.reason).not.toContain("b.test");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: an apostrophe inside a quoted URL path is not a closing quote, so the URL is masked
// through the apostrophe that follows the path.
test("a remote read error masks a quoted URL with an apostrophe inside its path", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/it's-path?${TOKEN}': denied`;
  const result = await runCleanup();
  expect(result.reason).toBe("the remote read failed: fatal: unable to access '<remote>': denied");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect(result.reason).not.toContain("example.test");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a closing apostrophe before the end of the text, whitespace, or one of :;,.) ends the
// quoted URL, so each terminator class masks the URL and keeps the text after it.
test("a closing apostrophe before each terminator ends the quoted URL", async () => {
  for (const [suffix, kept] of [
    ["", ""],
    [" then denied", " then denied"],
    [": denied", ": denied"],
    ["; denied", "; denied"],
    [", denied", ", denied"],
    [". denied", ". denied"],
    [") denied", ") denied"],
  ]) {
    remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/x?${TOKEN}'${suffix}`;
    const result = await runCleanup();
    expect(result.reason).toBe(`the remote read failed: fatal: unable to access '<remote>'${kept}`);
    expect(result.reason).not.toContain(SECRET);
    expect(result.reason).not.toContain(TOKEN);
    expect((await stat(workTree)).isDirectory()).toBe(true);
  }
});

// Usefulness: no closing apostrophe matches the rule, so the URL is still masked to the end of the
// text, as before, and leaves no credential.
test("a remote read error masks a quoted URL with no closing apostrophe", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/x?${TOKEN}`;
  const result = await runCleanup();
  expect(result.reason).toBe("the remote read failed: fatal: unable to access '<remote>");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: no closing apostrophe matches the rule but a later apostrophe exists, so the URL is
// still masked through the last apostrophe, as before, and leaves no credential.
test("a remote read error masks a quoted URL with no valid closing apostrophe", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/x?${TOKEN} and it's broken`;
  const result = await runCleanup();
  expect(result.reason).toBe("the remote read failed: fatal: unable to access '<remote>'s broken");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: an apostrophe inside a path or userinfo before punctuation is not a closing quote, so
// the refined rule masks the whole URL exactly as the previous rule did and leaves no credential.
for (const [name, stderr, masked] of [
  [
    "a path apostrophe before .git and a query",
    `fatal: unable to access 'https://user:secret@host/o/repo'.git/info/refs?token=SECRETTOKEN': The requested URL returned error: 403`,
    "fatal: unable to access '<remote>': The requested URL returned error: 403",
  ],
  [
    "a path apostrophe before a .git suffix",
    `fatal: unable to access 'https://u:pw@host/o/repo'.git'`,
    "fatal: unable to access '<remote>'",
  ],
  [
    "a userinfo apostrophe before a dot",
    `fatal: unable to access 'https://us'.er:secret@host/r'`,
    "fatal: unable to access '<remote>'",
  ],
  [
    "a host apostrophe before a dot",
    `fatal: unable to access 'https://u:secret@ho'.st/r'`,
    "fatal: unable to access '<remote>'",
  ],
  [
    "a userinfo apostrophe before a comma",
    `fatal: unable to access 'https://u:sec',ret@host/r'`,
    "fatal: unable to access '<remote>'",
  ],
]) {
  test(`a remote read error masks ${name}`, async () => {
    remoteRead.stderr = stderr;
    const result = await runCleanup();
    expect(result.reason).toBe(`the remote read failed: ${masked}`);
    expect(result.reason).not.toContain("secret");
    expect(result.reason).not.toContain("SECRETTOKEN");
    expect(result.reason).not.toContain("sec'");
    expect(result.reason).not.toContain(",ret");
    expect((await stat(workTree)).isDirectory()).toBe(true);
  });
}

// Usefulness: a single quoted URL that holds an apostrophe and a space stays whole, so a query token
// after it is masked exactly as the previous function masked it.
test("a remote read error masks a single quoted URL with an apostrophe and a space", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://user:secret@host/o/repo' ?token=SECRETTOKEN': URL rejected: Bad path`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>': URL rejected: Bad path",
  );
  expect(result.reason).not.toContain("secret");
  expect(result.reason).not.toContain("SECRETTOKEN");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a single quoted URL that holds an apostrophe, a dot, and a space stays whole, so a
// query token after it is masked exactly as the previous function masked it.
test("a remote read error masks a single quoted URL with an apostrophe, dot, and space", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://user:secret@host/o/repo'. ?token=SECRETTOKEN': URL rejected: Bad path`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>': URL rejected: Bad path",
  );
  expect(result.reason).not.toContain("secret");
  expect(result.reason).not.toContain("SECRETTOKEN");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: the first of two quoted URLs holds an apostrophe and a space, so the early close is
// rejected and the token before the second URL is masked with the first URL.
test("a remote read error masks a first quoted URL that holds a space and a query token", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://user:secret@host/o/repo' ?token=SECRETTOKEN' then 'https://v:secret2@host/b': URL rejected: Bad path`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>': URL rejected: Bad path",
  );
  expect(result.reason).not.toContain("secret");
  expect(result.reason).not.toContain("secret2");
  expect(result.reason).not.toContain("SECRETTOKEN");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a nested quoted scheme inside a query is not a second URL, so the query stays masked
// exactly as the previous function masked it.
test("a remote read error masks a nested scheme inside a query", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://user:secret@host/o/r?next=' then 'https://inner/x&token=SECRETTOKEN': The requested URL returned error: 403`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>': The requested URL returned error: 403",
  );
  expect(result.reason).not.toContain("then");
  expect(result.reason).not.toContain("next=");
  expect(result.reason).not.toContain("SECRETTOKEN");
  expect(result.reason).not.toContain("secret");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a nested quoted scheme after a fragment is not a second URL, so the fragment stays
// masked exactly as the previous function masked it.
test("a remote read error masks a nested scheme inside a fragment", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://user:secret@host/o/r#frag' word 'https://inner/x&token=SECRETTOKEN': The requested URL returned error: 403`;
  const result = await runCleanup();
  expect(result.reason).toBe(
    "the remote read failed: fatal: unable to access '<remote>': The requested URL returned error: 403",
  );
  expect(result.reason).not.toContain("word");
  expect(result.reason).not.toContain("#frag");
  expect(result.reason).not.toContain("SECRETTOKEN");
  expect(result.reason).not.toContain("secret");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

const BRANCH_ARGS = ["rev-parse", "--abbrev-ref", "HEAD"];
const STATUS_ARGS = ["status", "--porcelain"];
const CONFIRM_ARGS = ["status", "--porcelain=v2", "--branch", "--untracked-files=no"];

const ended = (exitCode, { stdout = "", stderr = "", timedOut = false } = {}) => ({
  exitCode,
  stdout,
  stderr,
  timedOut,
});

// A state read runner that answers from memory: a clean work tree on the recorded branch, with the
// reads of `answers` replaced.
function stateRunner(answers) {
  const table = new Map(answers.map(([args, result]) => [args.join(" "), result]));
  return async (args) => {
    const key = args.join(" ");
    if (table.has(key)) return table.get(key);
    if (key === BRANCH_ARGS.join(" ")) return ended(0, { stdout: recorded.branch });
    if (key === "rev-parse HEAD") return ended(0, { stdout: "a".repeat(40) });
    if (key === STATUS_ARGS.join(" ")) return ended(0);
    return ended(0, { stdout: `# branch.oid ${"a".repeat(40)}` });
  };
}

const failureOf = (args) => `the work tree read failed: git ${args.join(" ")}`;
const NOT_CHECKED_OUT = "the recorded branch is not checked out";

// Usefulness: verifies a failed or timed-out branch or status read names itself, a real difference
// keeps its reason, and the work tree stays with no removal (#2542). One test keeps the cleanup to
// one registration read stub and no Git process.
test("the cleanup state reads name a failed read and keep the work tree", async () => {
  const cases = [
    [[[BRANCH_ARGS, ended(1)]], `${failureOf(BRANCH_ARGS)} exit 1`],
    [[[BRANCH_ARGS, ended(3221225794)]], `${failureOf(BRANCH_ARGS)} exit 3221225794`],
    [[[BRANCH_ARGS, ended(0, { timedOut: true })]], `${failureOf(BRANCH_ARGS)} timed out`],
    [
      [[BRANCH_ARGS, ended(128, { stderr: `fatal: 'https://${SECRET}@host/o/r.git' failed` })]],
      `${failureOf(BRANCH_ARGS)} exit 128: fatal: '<remote>' failed`,
    ],
    [
      [
        [BRANCH_ARGS, ended(128)],
        [CONFIRM_ARGS, ended(128)],
      ],
      `${failureOf(BRANCH_ARGS)} exit 128`,
    ],
    [
      [
        [BRANCH_ARGS, ended(128, { stdout: "HEAD" })],
        [CONFIRM_ARGS, ended(0, { stdout: "# branch.oid (initial)" })],
      ],
      NOT_CHECKED_OUT,
    ],
    [[[BRANCH_ARGS, ended(0, { stdout: "other" })]], NOT_CHECKED_OUT],
    [[[STATUS_ARGS, ended(1)]], `${failureOf(STATUS_ARGS)} exit 1`],
    [[[STATUS_ARGS, ended(3221225794)]], `${failureOf(STATUS_ARGS)} exit 3221225794`],
    [
      [[STATUS_ARGS, ended(128, { stderr: "fatal: index\nerror: more" })]],
      `${failureOf(STATUS_ARGS)} exit 128: fatal: index error: more`,
    ],
    [[[STATUS_ARGS, ended(0, { timedOut: true })]], `${failureOf(STATUS_ARGS)} timed out`],
    [[[STATUS_ARGS, ended(0, { stdout: "?? a" })]], "the work tree is not clean"],
  ];
  remoteRead.registered = true;
  remoteRead.removals = 0;
  try {
    for (const [answers, reason] of cases) {
      expect(await runCleanup({ runner: stateRunner(answers) })).toEqual({
        removed: false,
        reason,
      });
    }
  } finally {
    remoteRead.registered = false;
  }
  expect(remoteRead.removals).toBe(0);
  expect((await stat(workTree)).isDirectory()).toBe(true);
});
