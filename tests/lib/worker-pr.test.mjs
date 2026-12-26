import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

// Answers the `git` reads of the resolver from memory, so each test stays in one process.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execBounded: (command, args, options) =>
      command === "git" ? gitDouble.answer(args) : real.execBounded(command, args, options),
  };
});

import { resolveWorkerPr } from "../../src/lib/worker-pr.mjs";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BRANCH = "feat/1877";
const ALIAS_REMOTE = "git@github-work:owner/repo.git";
const REASON = "PR 42 is not in the repository of remote origin";

// The branch state that the resolver reads: one branch, no configured branch remote, and `url` on
// `origin`.
function runState(url = ALIAS_REMOTE) {
  return (args) => {
    const ok = (stdout) => ({ exitCode: 0, stdout, stderr: "" });
    switch (JSON.stringify(args)) {
      case '["rev-parse","--verify","-q","HEAD"]':
        return ok(`${HEAD}\n`);
      case '["symbolic-ref","--short","-q","HEAD"]':
        return ok(`${BRANCH}\n`);
      case `["config","--get","branch.${BRANCH}.remote"]`:
        return { exitCode: 1, stdout: "", stderr: "" };
      case '["remote","get-url","origin"]':
        return ok(`${url}\n`);
      default:
        throw new Error(`unexpected git read: ${args.join(" ")}`);
    }
  };
}

// A `gh pr list` double that answers `entries`.
const listGh = (entries) => async () => ({
  status: 0,
  stdout: JSON.stringify(entries),
  stderr: "",
});

const pr = (url) => ({
  number: 42,
  headRefName: BRANCH,
  headRefOid: HEAD,
  isCrossRepository: false,
  url,
});

// An `ssh -G` double that answers `stdout`, and records each argument vector it receives.
function sshDouble(stdout, { status = 0 } = {}) {
  const calls = [];
  const ssh = async (args) => {
    calls.push(args);
    return { status, stdout, stderr: "", timedOut: false };
  };
  ssh.calls = calls;
  return ssh;
}

beforeEach(() => {
  gitDouble.answer = runState();
});
afterEach(() => {
  gitDouble.answer = null;
});

// Usefulness: verifies acceptance 1, since an SSH host alias that resolves to github.com declares its PR.
test("an SSH host alias that resolves to github.com declares the PR", async () => {
  const ssh = sshDouble("host github-work\nhostname github.com\nuser git\n");

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh,
  });

  expect(result).toEqual({ pr: 42, repo: "github.com/owner/repo" });
  expect(ssh.calls).toEqual([
    ["-G", "-l", "git", "github-work"],
    ["-G", "-l", "git", "github-work"],
  ]);
});

// Usefulness: verifies the user reaches ssh, so a Match user alias resolves and the PR is declared.
test("the remote user reaches the ssh read", async () => {
  const calls = [];
  const ssh = async (args) => {
    calls.push(args);
    const withUser = args.includes("-l") && args[args.indexOf("-l") + 1] === "git";
    return {
      status: 0,
      stdout: withUser ? "hostname github.com\n" : "hostname github-work\n",
      stderr: "",
      timedOut: false,
    };
  };

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh,
  });

  expect(result).toEqual({ pr: 42, repo: "github.com/owner/repo" });
  expect(calls).toEqual([
    ["-G", "-l", "git", "github-work"],
    ["-G", "-l", "git", "github-work"],
  ]);
});

// Usefulness: verifies a percent-encoded ssh URL user decodes to git and the PR is declared.
test("a percent-encoded ssh URL user decodes before the ssh read", async () => {
  gitDouble.answer = runState("ssh://%67it@github-work/owner/repo.git");
  const calls = [];
  const ssh = async (args) => {
    calls.push(args);
    const withUser = args.includes("-l") && args[args.indexOf("-l") + 1] === "git";
    return {
      status: 0,
      stdout: withUser ? "hostname github.com\n" : "hostname github-work\n",
      stderr: "",
      timedOut: false,
    };
  };

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh,
  });

  expect(result).toEqual({ pr: 42, repo: "github.com/owner/repo" });
  expect(calls).toEqual([
    ["-G", "-l", "git", "github-work"],
    ["-G", "-l", "git", "github-work"],
  ]);
});

// Usefulness: verifies acceptance 2, since the same alias remote still refuses a PR in another repository.
test("an SSH host alias remote refuses a PR in another repository", async () => {
  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/other/repo/pull/42")]),
    ssh: sshDouble("host github-work\nhostname github.com\nuser git\n"),
  });

  expect(result).toEqual({ pr: null, reason: REASON });
});

// Usefulness: verifies a failed SSH host read keeps today's refusal and the resolver never throws.
test("a failed SSH host read keeps the literal host and refuses without a throw", async () => {
  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh: sshDouble("", { status: 255 }),
  });

  expect(result).toEqual({ pr: null, reason: REASON });
});

// Usefulness: verifies a host that starts with a dash never reaches the ssh argument list.
test("a host that starts with a dash never reaches the ssh argument list", async () => {
  gitDouble.answer = runState("git@-oProxyCommand=evil:owner/repo.git");
  const ssh = sshDouble("hostname github.com\n");

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh,
  });

  expect(result).toEqual({ pr: null, reason: REASON });
  expect(ssh.calls).toEqual([]);
});

// Usefulness: verifies acceptance 1, since an alias that resolves to ssh.github.com declares the github.com PR.
test("an SSH host alias that resolves to ssh.github.com declares the PR", async () => {
  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh: sshDouble("host github-port\nhostname ssh.github.com\nuser git\n"),
  });

  expect(result).toEqual({ pr: 42, repo: "github.com/owner/repo" });
});

// Usefulness: verifies acceptance 1, since the literal ssh.github.com URL on port 443 declares the github.com PR.
test("a literal ssh URL for ssh.github.com on port 443 declares the PR", async () => {
  gitDouble.answer = runState("ssh://git@ssh.github.com:443/owner/repo.git");

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh: sshDouble("host ssh.github.com\nhostname ssh.github.com\nuser git\n"),
  });

  expect(result).toEqual({ pr: 42, repo: "github.com/owner/repo" });
});

// Usefulness: verifies acceptance 2, since a host that merely resembles ssh.github.com keeps its own identity.
test("a host that is not exactly ssh.github.com does not map to github.com", async () => {
  for (const host of [
    "ssh.github.example.com",
    "ssh.ghe.example.com",
    "github.example.com",
    "ssh.github.com.example.com",
    "foo.ssh.github.com",
  ]) {
    const result = await resolveWorkerPr({
      cwd: "/repo",
      head: HEAD,
      gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
      ssh: sshDouble(`hostname ${host}\n`),
    });

    expect(result, host).toEqual({ pr: null, reason: REASON });
  }
});

// Usefulness: verifies acceptance 2, since a GitHub Enterprise host matches its own PR and not github.com.
test("a GitHub Enterprise host keeps its own identity", async () => {
  gitDouble.answer = runState("git@ghe.example.com:owner/repo.git");
  const ssh = sshDouble("hostname ghe.example.com\n");

  const own = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://ghe.example.com/owner/repo/pull/42")]),
    ssh,
  });
  const github = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh: listGh([pr("https://github.com/owner/repo/pull/42")]),
    ssh,
  });

  expect(own).toEqual({ pr: 42, repo: "ghe.example.com/owner/repo" });
  expect(github).toEqual({ pr: null, reason: REASON });
});

const HTTPS_REMOTE = "https://github.com/owner/repo.git";
const BRANCH_ARGS = ["symbolic-ref", "--short", "-q", "HEAD"];
const CONFIG_ARGS = ["config", "--get", `branch.${BRANCH}.remote`];
const URL_ARGS = ["remote", "get-url", "origin"];
const HEAD_ARGS = ["rev-parse", "--verify", "-q", "HEAD"];
const CONFIRM_ARGS = ["status", "--porcelain=v2", "--branch", "--untracked-files=no"];
const OWN_PR = pr("https://github.com/owner/repo/pull/42");

const ended = (exitCode, { stdout = "", stderr = "", ...rest } = {}) => ({
  exitCode,
  stdout,
  stderr,
  ...rest,
});
const confirmed = (oid) => ended(0, { stdout: `# branch.oid ${oid}\n# branch.head ${BRANCH}\n` });

// Replaces the answers of some reads from their `from`th call on. `from` 2 is the read after the
// `gh` call, and a third entry item sets `from` for one answer. The unborn confirmation answers a
// commit unless `answers` sets it. `calls` counts the reads by argument list.
function withReads(answers, { from = 1 } = {}) {
  const base = runState(HTTPS_REMOTE);
  const calls = new Map();
  const table = new Map(
    answers.map(([args, result, first = from]) => [JSON.stringify(args), { result, first }]),
  );
  const answer = (args) => {
    const key = JSON.stringify(args);
    const count = (calls.get(key) ?? 0) + 1;
    calls.set(key, count);
    const entry = table.get(key);
    if (key === JSON.stringify(CONFIRM_ARGS)) return entry?.result ?? confirmed(HEAD);
    return entry && count >= entry.first ? entry.result : base(args);
  };
  answer.calls = calls;
  return answer;
}

const resolve = (options = {}) =>
  resolveWorkerPr({ cwd: "/repo", head: HEAD, gh: listGh([OWN_PR]), ...options });

const failureOf = (args) => `the work tree read failed: git ${args.join(" ")}`;

// Usefulness: verifies each failed or timed-out read before and after the `gh` call names itself
// and leaves the run undeclared with no mark (#2542).
test.each(
  [
    [BRANCH_ARGS, ended(128), "exit 128"],
    [BRANCH_ARGS, ended(3221225794), "exit 3221225794"],
    [BRANCH_ARGS, ended(undefined, { timedOut: true }), "timed out"],
    [CONFIG_ARGS, ended(128, { stderr: "fatal: bad config\n" }), "exit 128: fatal: bad config"],
    [CONFIG_ARGS, ended(3221225794), "exit 3221225794"],
    [CONFIG_ARGS, ended(undefined, { timedOut: true }), "timed out"],
    [URL_ARGS, ended(1), "exit 1"],
    [URL_ARGS, ended(3221225794), "exit 3221225794"],
    [URL_ARGS, ended(undefined, { timedOut: true }), "timed out"],
    [HEAD_ARGS, ended(1), "exit 1"],
    [HEAD_ARGS, ended(3221225794), "exit 3221225794"],
    [HEAD_ARGS, ended(128, { stderr: "fatal: bad\n" }), "exit 128: fatal: bad"],
    [HEAD_ARGS, ended(0, { timedOut: true }), "timed out"],
    [HEAD_ARGS, ended(undefined), "ended with no exit code"],
  ].flatMap(([args, result, end]) => [
    [1, "before", `${failureOf(args)} ${end}`, args, result],
    [2, "after", `${failureOf(args)} ${end}`, args, result],
  ]),
)("read %i (%s the gh call): %s", async (from, _when, reason, args, result) => {
  gitDouble.answer = withReads([[args, result]], { from });

  expect(await resolve()).toEqual({ pr: null, reason });
});

// Usefulness: verifies only a confirmation that says `(initial)` keeps the unborn result, a canceled
// one is a canceled read, and any other one leaves the head read failed (#2542).
test.each([
  ["unborn", confirmed("(initial)"), "the work tree head changed after the worker turn"],
  ["a commit", confirmed(HEAD), `${failureOf(HEAD_ARGS)} exit 1`],
  ["a failure", ended(128), `${failureOf(HEAD_ARGS)} exit 1`],
  ["a timeout", ended(undefined, { timedOut: true }), `${failureOf(HEAD_ARGS)} exit 1`],
  [
    "a cancel",
    ended(undefined, { isCanceled: true }),
    "the PR read failed: git status was canceled",
  ],
])("a failed head read with a confirmation of %s", async (_name, confirmation, reason) => {
  gitDouble.answer = withReads([
    [HEAD_ARGS, ended(1)],
    [CONFIRM_ARGS, confirmation],
  ]);

  expect(await resolve()).toEqual({ pr: null, reason });
});

// Usefulness: verifies a failed read after a `confirm` refusal sets neither `trusted` nor `undeclaredPr` (#2542).
test("a failed read after a confirm refusal carries no refusal mark", async () => {
  gitDouble.answer = withReads([[HEAD_ARGS, ended(3221225794)]], { from: 2 });

  const result = await resolve({ confirm: async () => "refused" });

  expect(result).toEqual({ pr: null, reason: `${failureOf(HEAD_ARGS)} exit 3221225794` });
});

// Usefulness: verifies a canceled state read keeps the PR read reason (#2542).
test("a canceled branch read keeps the PR read reason", async () => {
  gitDouble.answer = withReads([[BRANCH_ARGS, ended(undefined, { isCanceled: true })]]);

  expect(await resolve()).toEqual({
    pr: null,
    reason: "the PR read failed: git symbolic-ref was canceled",
  });
});

// Usefulness: verifies each real difference and each Git answer code keeps its reason, ahead of a
// failed head read where the order says so (#2542).
test.each([
  [
    "a detached head",
    [
      [BRANCH_ARGS, ended(1)],
      [HEAD_ARGS, ended(128)],
    ],
    1,
    "the work tree has no checked-out branch",
  ],
  [
    "a missing remote",
    [
      [URL_ARGS, ended(2)],
      [HEAD_ARGS, ended(128)],
    ],
    1,
    "remote origin names no GitHub repository",
  ],
  [
    "a moved head",
    [[HEAD_ARGS, ended(0, { stdout: `${"f".repeat(40)}\n` })]],
    1,
    "the work tree head changed after the worker turn",
  ],
  [
    "a head that moves during the gh call",
    [[HEAD_ARGS, ended(0, { stdout: `${"f".repeat(40)}\n` })]],
    2,
    "the branch, remote, or head changed during the PR read",
  ],
])("%s keeps its reason", async (_name, answers, from, reason) => {
  gitDouble.answer = withReads(answers, { from });

  expect(await resolve()).toEqual({ pr: null, reason });
});

const CANCELED = ended(undefined, { isCanceled: true });
const TIMED_OUT = ended(undefined, { timedOut: true });
const canceledRead = (command) => `the PR read failed: git ${command} was canceled`;
const CHANGED = "the branch, remote, or head changed during the PR read";
const NO_REPO = [URL_ARGS, ended(2)];

// Usefulness: verifies a canceled or timed-out read throws past a missing remote or a failed config
// or URL read, so that fact never hides it (#2542).
test.each(
  [
    [
      "a missing remote and a canceled head",
      [NO_REPO, [HEAD_ARGS, CANCELED]],
      canceledRead("rev-parse"),
    ],
    [
      "a missing remote and a head timeout",
      [NO_REPO, [HEAD_ARGS, TIMED_OUT]],
      `${failureOf(HEAD_ARGS)} timed out`,
    ],
    [
      "a failed config read and a canceled URL read",
      [
        [CONFIG_ARGS, ended(128)],
        [URL_ARGS, CANCELED],
      ],
      canceledRead("remote"),
    ],
    [
      "a failed config read and a URL timeout",
      [
        [CONFIG_ARGS, ended(128)],
        [URL_ARGS, TIMED_OUT],
      ],
      `${failureOf(URL_ARGS)} timed out`,
    ],
    [
      "a failed config read and a head timeout",
      [
        [CONFIG_ARGS, ended(128)],
        [HEAD_ARGS, TIMED_OUT],
      ],
      `${failureOf(HEAD_ARGS)} timed out`,
    ],
    [
      "a failed URL read and a canceled head",
      [
        [URL_ARGS, ended(128)],
        [HEAD_ARGS, CANCELED],
      ],
      canceledRead("rev-parse"),
    ],
    [
      "a URL timeout and a canceled head",
      [
        [URL_ARGS, TIMED_OUT],
        [HEAD_ARGS, CANCELED],
      ],
      `${failureOf(URL_ARGS)} timed out`,
    ],
  ].flatMap(([name, answers, reason]) => [
    [name, 1, answers, reason],
    [name, 2, answers, reason],
  ]),
)("%s in read %i", async (_name, from, answers, reason) => {
  gitDouble.answer = withReads(answers, { from });

  expect(await resolve()).toEqual({ pr: null, reason });
});

const OTHER_CONFIG = ["config", "--get", "branch.other.remote"];
const OTHER_BRANCH = [
  [BRANCH_ARGS, ended(0, { stdout: "other\n" }), 2],
  [OTHER_CONFIG, ended(1), 1],
];
const OTHER_REPO = [URL_ARGS, ended(0, { stdout: "https://github.com/other/repo.git\n" }), 2];

// Usefulness: verifies a branch or repository fact settles the result ahead of a later failed read,
// with no unborn confirmation (#2542).
test.each([
  [
    "a missing remote and a failed head",
    [NO_REPO, [HEAD_ARGS, ended(1)]],
    "remote origin names no GitHub repository",
  ],
  ["a changed branch and a failed head", [...OTHER_BRANCH, [HEAD_ARGS, ended(1), 2]], CHANGED],
  ["a changed repository and a failed head", [OTHER_REPO, [HEAD_ARGS, ended(128), 2]], CHANGED],
  [
    "a changed branch and a failed config read",
    [...OTHER_BRANCH, [OTHER_CONFIG, ended(128), 1]],
    CHANGED,
  ],
  ["a changed branch and a failed URL read", [...OTHER_BRANCH, [URL_ARGS, ended(128), 2]], CHANGED],
])("%s keeps the settled reason", async (_name, answers, reason) => {
  const git = withReads(answers);
  gitDouble.answer = git;

  expect(await resolve()).toEqual({ pr: null, reason });
  expect(git.calls.has(JSON.stringify(CONFIRM_ARGS))).toBe(false);
});

// Usefulness: verifies the resolver never inspects a thrown value in a way that can throw (#2542).
test("a gh rejection whose prototype lookup throws gives a readable refusal", async () => {
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("trap");
      },
    },
  );

  const result = await resolve({
    gh: async () => {
      throw hostile;
    },
  });

  expect(result).toEqual({ pr: null, reason: expect.stringMatching(/^the PR read failed: \S/) });
});

// An `ssh -G` double whose call number `from` gives `end()`, and every other call a github.com host.
function endingSsh(from, end) {
  const good = sshDouble("hostname github.com\n");
  let calls = 0;
  return async (args) => (++calls === from ? end() : good(args));
}

const gaveUp = (timedOut) => ({ status: undefined, stdout: "", stderr: "", timedOut });

// Usefulness: a timed-out `ssh -G` read names itself and never reads as another repository or a
// changed remote (#2639).
test.each([1, 2])("a timed-out ssh read %i names that read", async (from) => {
  const gh = vi.fn(listGh([pr("https://github.com/owner/repo/pull/42")]));
  const ssh = endingSsh(from, () => gaveUp(true));

  const result = await resolveWorkerPr({ cwd: "/repo", head: HEAD, gh, ssh });

  expect(result).toEqual({ pr: null, reason: "the work tree read failed: ssh -G timed out" });
  expect(gh).toHaveBeenCalledTimes(from - 1);
});

// Usefulness: a cancel during an `ssh -G` read reads as a cancel, before and after the `gh` read (#2639).
test.each([1, 2])("a cancel during ssh read %i reads as a cancel", async (from) => {
  const gh = vi.fn(listGh([pr("https://github.com/owner/repo/pull/42")]));
  const controller = new AbortController();
  const ssh = endingSsh(from, () => (controller.abort(), gaveUp(false)));

  const result = await resolveWorkerPr({
    cwd: "/repo",
    head: HEAD,
    gh,
    ssh,
    signal: controller.signal,
  });

  expect(result).toEqual({ pr: null, reason: "the PR read failed: ssh -G was canceled" });
  expect(gh).toHaveBeenCalledTimes(from - 1);
});
