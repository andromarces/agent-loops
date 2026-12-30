import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { cleanupLoop } from "../../src/batch/cleanup.mjs";
import { createLoopWorkTree } from "../../src/batch/git.mjs";
import { acquireClaim, batchPaths } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const SECRET = "user:secret";
const TOKEN = "token=secret";
const remoteRead = vi.hoisted(() => ({
  stderr: "",
  registered: false,
  removals: 0,
  replies: null,
  ancestor: null,
}));

// The stub fails the remote base read with the current credential-bearing URL and leaves every other
// Git call of the cleanup checks real, unless a case queues a reply.
vi.mock("../../src/batch/git.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    fetchRemoteBranch: async () => null,
    isAncestor: async (...args) => remoteRead.ancestor ?? real.isAncestor(...args),
    findRegisteredWorkTrees: async (...args) =>
      remoteRead.registered
        ? { own: [{ locked: false }], reason: null }
        : real.findRegisteredWorkTrees(...args),
    removeWorkTree: async (...args) => {
      remoteRead.removals += 1;
      // A stubbed registration keeps the fixture work tree for the later cases.
      if (remoteRead.registered) return { removed: false, reason: "removal stub" };
      return real.removeWorkTree(...args);
    },
    git: async (args, cwd, options) => {
      // A queued reply list per command serves the base tip reads of one case, in call order.
      const queued = remoteRead.replies?.[args[0]];
      if (queued) return queued.shift();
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
      ...options.loop,
    },
    runsRoot: options.runsRoot ?? runsRoot,
    gh: options.gh ?? null,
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
const HEAD_ARGS = ["rev-parse", "HEAD"];
const STATUS_ARGS = ["status", "--porcelain"];
const PRINTED_ID = "a".repeat(40);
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
    if (key === HEAD_ARGS.join(" ")) return ended(0, { stdout: PRINTED_ID });
    if (key === STATUS_ARGS.join(" ")) return ended(0);
    return ended(0, { stdout: `# branch.oid ${PRINTED_ID}` });
  };
}

const failureOf = (args) => `the work tree read failed: git ${args.join(" ")}`;
const NOT_CHECKED_OUT = "the recorded branch is not checked out";

// An open pull request at the printed commit id, which proves the push for that id (ADR 0210).
const openPullAtPrintedId = async () => ({
  status: 0,
  stdout: JSON.stringify({ state: "OPEN", headRefOid: PRINTED_ID, mergeCommit: null }),
  stderr: "",
});

// Usefulness: verifies a failed or timed-out branch, HEAD, or status read names itself, a printed
// commit id of such a read removes nothing, a real difference keeps its reason, and the work tree
// stays with no removal (#2542, #2559). One test keeps the cleanup to one registration read stub
// and no Git process for the state reads.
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
    // Usefulness: a failed HEAD read with no output names the read, not unpushed work.
    [[[HEAD_ARGS, ended(128)]], `${failureOf(HEAD_ARGS)} exit 128`],
    [[[HEAD_ARGS, ended(3221225794)]], `${failureOf(HEAD_ARGS)} exit 3221225794`],
    // Usefulness: a commit id printed by a failed HEAD read never proves a push.
    [
      [[HEAD_ARGS, ended(128, { stdout: PRINTED_ID })]],
      `${failureOf(HEAD_ARGS)} exit 128`,
      openPullAtPrintedId,
    ],
    // Usefulness: a timed-out HEAD read with exit code 0 and a commit id never proves a push.
    [
      [[HEAD_ARGS, ended(0, { stdout: PRINTED_ID, timedOut: true })]],
      `${failureOf(HEAD_ARGS)} timed out`,
      openPullAtPrintedId,
    ],
    // Usefulness: the HEAD read reason keeps no credential of a remote URL.
    [
      [[HEAD_ARGS, ended(128, { stderr: `fatal: 'https://${SECRET}@host/o/r.git' failed` })]],
      `${failureOf(HEAD_ARGS)} exit 128: fatal: '<remote>' failed`,
    ],
    // Usefulness: a work tree that is not clean keeps its reason when the HEAD read also failed.
    [
      [
        [HEAD_ARGS, ended(128)],
        [STATUS_ARGS, ended(0, { stdout: "?? a" })],
      ],
      "the work tree is not clean",
    ],
    // Usefulness: a good HEAD read continues to the push proof.
    [[], "the remote read failed: fatal: remote down"],
  ];
  remoteRead.stderr = "fatal: remote down";
  remoteRead.registered = true;
  remoteRead.removals = 0;
  try {
    for (const [answers, reason, gh] of cases) {
      expect(await runCleanup({ runner: stateRunner(answers), gh })).toEqual({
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

const TIP = `${PRINTED_ID}\trefs/heads/base`;
const late = (exitCode, stdout = "") => ended(exitCode, { stdout, timedOut: true });
const missing = () => ended(1);
const TIMED_OUT = "the remote read failed: timed out";

// Usefulness: issue #2640 never takes a base tip from a timed-out `ls-remote`, `cat-file`, or fetch
// as pushed proof, so no work tree removal runs. The last two rows keep the tip of completed reads.
const U = "https://host.example/o/repo";

test.each([
  ["a timed-out ls-remote with exit 0", { "ls-remote": [late(0, TIP)] }, TIMED_OUT],
  [
    "a timed-out ls-remote with exit 2 and stderr",
    { "ls-remote": [ended(2, { stderr: "fatal: partial", timedOut: true })] },
    TIMED_OUT,
  ],
  ["a timed-out first cat-file", { "cat-file": [late(0)], fetch: [late(0)] }, TIMED_OUT],
  ["a timed-out fetch", { "cat-file": [missing()], fetch: [late(0)] }, TIMED_OUT],
  [
    "a timed-out second cat-file",
    { "cat-file": [missing(), late(0)], fetch: [ended(0)] },
    TIMED_OUT,
  ],
  [
    "a timed-out first cat-file and completed fetch reads",
    { "cat-file": [late(0), ended(0)], fetch: [ended(0)] },
    "removal stub",
  ],
  ["completed reads", { "cat-file": [ended(0)] }, "removal stub"],
])("the base tip proof after %s", async (_name, replies, reason) => {
  remoteRead.replies = { "ls-remote": [ended(0, { stdout: TIP })], ...replies };
  remoteRead.ancestor = true;
  remoteRead.registered = true;
  remoteRead.removals = 0;
  try {
    expect(await runCleanup({ runner: stateRunner([]) })).toEqual({ removed: false, reason });
    expect(remoteRead.removals).toBe(reason === "removal stub" ? 1 : 0);
    expect(Object.values(remoteRead.replies).flat()).toEqual([]);
  } finally {
    remoteRead.replies = null;
    remoteRead.ancestor = null;
    remoteRead.registered = false;
  }
});

// Issue #2662: a canceled base read is no pushed proof. The timed-out rows set no cancel.
test.each(["ls-remote", "cat-file"])("a canceled %s read keeps the work tree", async (command) => {
  remoteRead.replies = {
    "ls-remote": [ended(0, { stdout: TIP })],
    "cat-file": [ended(0), ended(0)],
    fetch: [ended(0)],
  };
  Object.assign(remoteRead.replies[command][0], { isCanceled: true });
  if (command === "cat-file") remoteRead.replies.fetch[0].isCanceled = true;
  remoteRead.registered = true;
  remoteRead.removals = 0;
  try {
    expect(await runCleanup({ runner: stateRunner([]) })).toEqual({
      removed: false,
      reason: "the remote read failed: canceled",
    });
    expect(remoteRead.removals).toBe(0);
  } finally {
    remoteRead.replies = null;
    remoteRead.registered = false;
  }
});

// Issue #2662: the remote read reason holds no trimmed secret. No other test keeps its marked line.
test("the remote read reason holds no secret that ends in a line break", async () => {
  const secret = "synthetic-2662-remote-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
  remoteRead.stderr = `fatal: ${secret}`;
  remoteRead.registered = true;
  try {
    const { reason } = await runCleanup({ runner: stateRunner([]) });
    expect(reason.includes(secret)).toBe(false);
    expect(reason.includes("fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]")).toBe(true);
  } finally {
    remoteRead.registered = false;
    vi.unstubAllEnvs();
  }
});

// Issue #2662: a canceled read names the cancel. With exit 0, the text drops the stderr line.
test.each([
  [128, "the remote read failed: canceled: fatal: injected"],
  [0, "the remote read failed: canceled"],
])("a canceled read with exit %s and stderr names the cancel", async (exitCode, reason) => {
  remoteRead.replies = {
    "ls-remote": [{ ...ended(exitCode, { stderr: "fatal: injected" }), isCanceled: true }],
  };
  remoteRead.registered = true;
  try {
    expect((await runCleanup({ runner: stateRunner([]) })).reason).toBe(reason);
  } finally {
    remoteRead.replies = null;
    remoteRead.registered = false;
  }
});

// Replies that fail one of the three base reads with `stderr`.
const failedRead = (site, stderr, isCanceled = false) => {
  const failed = { ...ended(128, { stderr }), isCanceled };
  const listed = [ended(0, { stdout: TIP })];
  if (site === "ls-remote") return { "ls-remote": [failed] };
  if (site === "fetch") return { "ls-remote": listed, "cat-file": [missing()], fetch: [failed] };
  return { "ls-remote": listed, "cat-file": [missing(), failed], fetch: [ended(0)] };
};

const RECORD = "endpoint=https://host.example/api password=synthetic-2662-password";
const oneLineRecord = { name: "CREDENTIALS", value: `${RECORD}\n`, stderr: RECORD };
const TWO_LINES = "synthetic-2662-first\nsynthetic-2662-second";
const twoLines = { name: "CREDENTIALS", value: `${TWO_LINES}\n`, stderr: TWO_LINES };
const EXIT_STATUS = "exit status 128";

// Issue #2662: a cut or a mask before the redaction shows no part of a secret. No other test splits
// a secret value of a completed read. The last two rows keep the present text.
test.each([
  ["a one-line record at ls-remote", "ls-remote", oneLineRecord, "password", EXIT_STATUS],
  ["a one-line record at fetch", "fetch", oneLineRecord, "password", EXIT_STATUS],
  ["a one-line record at cat-file", "cat-file", oneLineRecord, "password", EXIT_STATUS],
  ["a two-line value", "ls-remote", twoLines, "first", EXIT_STATUS],
  [
    "a two-line value with CRLF stderr",
    "ls-remote",
    { ...twoLines, stderr: TWO_LINES.replace("\n", "\r\n") },
    "first",
    EXIT_STATUS,
  ],
  [
    "a variable that holds a URL start",
    "ls-remote",
    {
      name: "AUTH_BASE_URL",
      value: "https://host.example",
      stderr: "fatal: unable to access 'https://host.example/r?key=synthetic-2662-cred': 403",
    },
    "cred",
    EXIT_STATUS,
  ],
  [
    "a secret inside a masked URL",
    "ls-remote",
    {
      name: "AGENT_LOOP_DUMMY_TOKEN",
      value: "synthetic-2662-query",
      stderr: "fatal: unable to access 'https://host.example/r?key=synthetic-2662-query': 403",
    },
    "query",
    "fatal: unable to access '<remote>': 403",
  ],
  [
    "a stderr with no secret and a lone CR",
    "ls-remote",
    {
      name: "AGENT_LOOP_DUMMY_TOKEN",
      value: "synthetic-2662-unused",
      stderr: "fatal: https://host.example/a\rdone",
    },
    "unused",
    "fatal: <remote>done",
  ],
])("the remote read reason of %s", async (_name, site, secret, hidden, text) => {
  vi.stubEnv(secret.name, secret.value);
  remoteRead.replies = failedRead(site, secret.stderr);
  remoteRead.registered = true;
  try {
    const { reason } = await runCleanup({ runner: stateRunner([]) });

    expect(reason.includes(`synthetic-2662-${hidden}`)).toBe(false);
    expect(reason === `the remote read failed: ${text}`).toBe(true);
  } finally {
    remoteRead.replies = null;
    remoteRead.registered = false;
    vi.unstubAllEnvs();
  }
});

// Issue #2662: a canceled read with a split secret is `canceled` alone. No other test cancels one.
test("a canceled read with a split secret value shows no stderr", async () => {
  vi.stubEnv(oneLineRecord.name, oneLineRecord.value);
  remoteRead.replies = failedRead("ls-remote", oneLineRecord.stderr, true);
  remoteRead.registered = true;
  try {
    const { reason } = await runCleanup({ runner: stateRunner([]) });

    expect(reason === "the remote read failed: canceled").toBe(true);
  } finally {
    remoteRead.replies = null;
    remoteRead.registered = false;
    vi.unstubAllEnvs();
  }
});

const URL_REST = "fatal: unable to access 'https://host.example/r?key=synthetic-2662-cred': 403";
const DSN = "https://synthetic-2662-dsn@host.example/1";
const BESIDE = "fatal: synthetic-2662-plain at 'https://host.example/r': 403";
const marked = (name) => `: fatal: [redacted:${name}]`;
const CREDENTIALS = { CREDENTIALS: RECORD };
const KEPT = ": fatal: [redacted:CREDENTIALS]";
const URL_START = { AUTH_BASE_URL: "https://host.example" };
const PATH_REST = "fatal: https://host.example/synthetic-2662-cred";
const PORT_REST = "fatal: https://host.example:8443/synthetic-2662-cred";
const SCP = { AUTH_TARGET: "synthetic-user@host.example" };
const SCP_REST = "fatal: synthetic-user@host.example:o/synthetic-2662-cred";
const TIMEOUT = { timedOut: true };
const CANCEL = { isCanceled: true };

// Issue #2662: the work tree read reason drops the stderr only when a marker keeps a URL rest, and
// keeps every other marked text. No other test sends a secret environment value through this mask.
test.each([
  ["a URL start", { AUTH_BASE_URL: "https://host.example" }, URL_REST, "cred", ""],
  ["a URL start and a break", { AUTH_BASE_URL: "https://host.example\n" }, URL_REST, "cred", ""],
  [
    "a secret beside a masked URL",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-plain\n" },
    BESIDE,
    "plain",
    ": fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN] at '<remote>': 403",
  ],
  [
    "a secret inside a masked URL",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-cred" },
    URL_REST,
    "cred",
    ": fatal: unable to access '<remote>': 403",
  ],
  [
    "a two-line value",
    { CREDENTIALS: `${TWO_LINES}\n` },
    `fatal: ${TWO_LINES.replace("\n", "\r\n")}`,
    "first",
    marked("CREDENTIALS"),
  ],
  ["a URL value", { SENTRY_DSN: DSN }, `fatal: ${DSN}`, "dsn", marked("SENTRY_DSN")],
  [
    "a URL value with a short marker",
    { SENTRY_DSN: DSN, AGENT_LOOP_DUMMY_TOKEN: "SENTRY_DSN" },
    `fatal: ${DSN}`,
    "dsn",
    ": fatal: [*]",
  ],
  [
    "no secret and a lone CR",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-unused" },
    "fatal: https://host.example/a\rdone",
    "unused",
    ": fatal: <remote>",
  ],
  ["a record after a timeout", CREDENTIALS, `fatal: ${RECORD}`, "password", KEPT, TIMEOUT],
  [
    "a record before more text",
    CREDENTIALS,
    `fatal: ${RECORD}: denied`,
    "password",
    `${KEPT}: denied`,
  ],
  [
    "a record in brackets",
    CREDENTIALS,
    `fatal: (${RECORD}): denied`,
    "password",
    ": fatal: ([redacted:CREDENTIALS]): denied",
  ],
  [
    "a quoted record",
    CREDENTIALS,
    `fatal: '${RECORD}'`,
    "password",
    ": fatal: '[redacted:CREDENTIALS]'",
  ],
  [
    "a two-line record that ends before the next line",
    { CREDENTIALS: `${RECORD.replace(" ", "\n")}\n` },
    `error: ${RECORD.replace(" ", "\n")}\nfatal: done`,
    "password",
    ": error: [redacted:CREDENTIALS]fatal: done",
  ],
  [
    "a token used as a path",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-ref" },
    "fatal: refs/synthetic-2662-ref/x and https://host.example/a",
    "ref",
    ": fatal: refs/[redacted:AGENT_LOOP_DUMMY_TOKEN]/x and <remote>",
  ],
  ["a URL path rest", URL_START, PATH_REST, "cred", ""],
  ["a URL port rest", URL_START, PORT_REST, "cred", ""],
  ["an SCP path rest", SCP, SCP_REST, "cred", ""],
  [
    "a URL rest after a short marker",
    { ...URL_START, AGENT_LOOP_DUMMY_TOKEN: "AUTH_BASE_URL" },
    URL_REST,
    "cred",
    "",
  ],
  ["a URL rest after a timeout", URL_START, URL_REST, "cred", "", TIMEOUT],
  ["a URL rest after a cancel", URL_START, URL_REST, "cred", "", CANCEL],
  // Usefulness: a masked URL start drops a space-start token rest inside the quoted URL (#2690).
  [
    "a URL rest that starts with a space inside the quoted URL",
    { AUTH_BASE_URL: U },
    `fatal: unable to access '${U} ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: the same space-start rest is dropped when the secret ends in a line break (#2690, ADR 0361).
  [
    "a URL rest that starts with a space when the secret ends in a line break",
    { AUTH_BASE_URL: U + "\n" },
    `fatal: unable to access '${U} ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: the rest after the closing quote is dropped when the secret hides the URL (#2690).
  [
    "a URL rest after the quoted URL closing quote",
    { AUTH_BASE_URL: U },
    `fatal: unable to access '${U}' ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: the same rest is dropped after a [*] marker (#2690).
  [
    "a URL rest after the quoted URL closing quote with a star marker",
    { AUTH_BASE_URL: U, AGENT_LOOP_DUMMY_TOKEN: "AUTH_BASE_URL" },
    `fatal: unable to access '${U}' ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: a value that starts with the quote still hides the URL rest (#2690).
  [
    "a URL rest when the secret starts with the quote",
    { AUTH_BASE_URL: "'" + U },
    `fatal: unable to access '${U} ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: a marker before a token param in text with no URL keeps the origin/main result (#2690).
  [
    "a marker before a token param in text with no URL",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-plain" },
    "fatal: synthetic-2662-plain ?token=x: 403",
    "plain",
    ": fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN] ?token=x: 403",
  ],
  // Usefulness: a whole quoted URL value keeps the marker result with no rest (#2690).
  [
    "a whole quoted URL value with no rest",
    { AUTH_BASE_URL: U },
    `fatal: unable to access '${U}': 403`,
    "rest",
    ": fatal: unable to access '[redacted:AUTH_BASE_URL]': 403",
  ],
  // Usefulness: a direct rest that appears inside another word is still dropped (#2690).
  // Not redundant: the line-tail check alone keeps this text.
  [
    "a direct rest that appears inside another word",
    { AUTH_BASE_URL: "https://host.example/r?key=" },
    "fatal: the cred9x helper failed at https://host.example/r?key=cred9",
    "rest",
    "",
  ],
  // Usefulness: two markers on one line both hide their URL rest (#2690).
  [
    "two markers on one line both hide their URL rest",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-ref", AUTH_BASE_URL: U },
    `fatal: refs/synthetic-2662-ref/x at '${U}' ?token=synthetic-2662-rest': 403`,
    "rest",
    "",
  ],
  // Usefulness: line-tail check keeps a no-URL stderr with a masked host (#2690).
  // Not redundant: existing rows all include a URL or a URL-like rest.
  [
    "a no-URL stderr with a masked host keeps its text",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-ref", AUTH_HOST: "mail.example" },
    "fatal: synthetic-2662-ref for dev@mail.example denied",
    "ref",
    ": fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN] for <remote> denied",
  ],
  // Usefulness: the same no-URL case keeps both lines after redaction (#2690).
  // Not redundant: single-line row does not cover the line-split tail check.
  [
    "a no-URL two-line stderr with a masked host keeps its text",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-ref", AUTH_HOST: "mail.example" },
    "error: synthetic-2662-ref for dev@mail.example denied\nfatal: done",
    "ref",
    ": error: [redacted:AGENT_LOOP_DUMMY_TOKEN] for <remote> denied fatal: done",
  ],
  // Usefulness: a line-break secret before a masked host keeps the next line (#2690).
  // Not redundant: combines trimmed-secret marker and masked-host tail on separate lines.
  [
    "a line-break secret before a masked host keeps the next line",
    { AGENT_LOOP_DUMMY_TOKEN: "synthetic-2662-ref\n", AUTH_HOST: "mail.example" },
    "error: synthetic-2662-ref\nfatal: dev@mail.example denied",
    "ref",
    ": error: [redacted:AGENT_LOOP_DUMMY_TOKEN]fatal: <remote> denied",
  ],
])("the work tree read reason of %s", async (_name, env, stderr, hidden, text, how = {}) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  remoteRead.registered = true;
  try {
    const failed = { ...ended(128, { stderr }), ...how };
    const { reason } = await runCleanup({ runner: stateRunner([[STATUS_ARGS, failed]]) });
    let end = "exit 128";
    if (how.timedOut) end = "timed out";
    if (how.isCanceled) end = "was canceled";

    expect(reason.includes(`synthetic-2662-${hidden}`)).toBe(false);
    expect(reason === `${failureOf(STATUS_ARGS)} ${end}${text}`).toBe(true);
  } finally {
    remoteRead.registered = false;
    vi.unstubAllEnvs();
  }
});

// Requirement: a claim reason names the item kind of the loop (issue #2832).
// Usefulness: each claim reason is read by a person. Not redundant: no other case reads the reasons.
test("each claim reason names the item kind", async () => {
  const claimsRoot = await mkdtemp(join(tmpdir(), "batch-remote-read-claims-"));
  // The registration stub and this runner answer every Git read before the claim check.
  const runner = async ([command, flag]) => ({
    exitCode: 0,
    stdout: command === "status" ? "" : flag === "--abbrev-ref" ? "batch/b1/remote-read" : "head",
  });
  const claims = [
    ["is held by an unreadable record", "{"],
    ["belongs to another batch", JSON.stringify({ batchId: "b2", pid: process.pid })],
    ["is held by a live process", JSON.stringify({ batchId: "b1", pid: process.ppid })],
  ];
  remoteRead.registered = true;
  try {
    for (const [item, kind] of [
      [7, "issue"],
      ["pr-5", "pull request"],
      ["task-b", "task"],
    ]) {
      for (const [state, record] of claims) {
        const file = batchPaths(claimsRoot).claim(REPO_KEY, item);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, record);
        const result = await runCleanup({
          runner,
          runsRoot: claimsRoot,
          loop: { issue: item },
        });
        expect(result.reason).toBe(`the ${kind} claim ${state}`);
      }
    }
  } finally {
    remoteRead.registered = false;
    await removePath(claimsRoot);
  }
});
