import { mkdir, mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { execa } from "execa";
import {
  assertWritableDirectory,
  parseBatchArgs,
  prepareBatch,
  prepareRepository,
  refuseRootInGitWorkTree,
  workTreeEntries,
} from "../../src/batch/args.mjs";
import { gitOrThrow } from "../../src/batch/git.mjs";
import { taskTextFor } from "../../src/batch/worker.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { canonicalPath } from "../../src/lib/canonical-path.mjs";

const BASE = [
  "--repo",
  "REPO",
  "--issue",
  "1",
  "--orchestrator",
  "codex",
  "--worker",
  "claude",
  "--reviewer",
  "agy",
  "--loops",
  "2",
  "--max-steps",
  "10",
];

function args(overrides = {}) {
  const options = {
    repo: "REPO",
    issues: [1],
    orchestrator: "codex",
    worker: "claude",
    reviewer: "agy",
    loops: 2,
    maxSteps: 10,
  };
  return { ...options, ...overrides };
}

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

// Usefulness: a missing --loops is the owner decision that keeps the count required.
test("missing --loops is a usage error", () => {
  expect(() =>
    parseBatchArgs(BASE.filter((value) => value !== "--loops" && value !== "2")),
  ).toThrow("Missing required --loops.");
});

// Usefulness: the accepted loop range is 1 to 64.
test("a loop count outside 1 to 64 is a usage error", () => {
  expect(() => parseBatchArgs([...BASE].map((v) => (v === "2" ? "0" : v)))).toThrow(
    "--loops must be an integer from 1 to 64.",
  );
  expect(() => parseBatchArgs([...BASE].map((v) => (v === "2" ? "65" : v)))).toThrow(
    "--loops must be an integer from 1 to 64.",
  );
});

// Usefulness: --skip-adr is repeatable and accepts a zero-padded number, defaults to empty, and
// refuses a missing, zero, negative, or non-numeric value. Not redundant: no other setting test
// covers a repeatable numeric list.
test("--skip-adr parses repeated and zero-padded values, defaults to empty, and refuses invalid ones", () => {
  expect(parseBatchArgs(BASE).skipAdr).toEqual([]);
  const options = parseBatchArgs([
    ...BASE,
    "--skip-adr",
    "0008",
    "--skip-adr",
    "12",
    "--skip-adr",
    "8",
  ]);
  expect(options.skipAdr).toEqual([8, 12, 8]);
  expect(() => parseBatchArgs([...BASE, "--skip-adr"])).toThrow("--skip-adr");
  for (const value of ["0", "-1", "abc"]) {
    expect(() => parseBatchArgs([...BASE, "--skip-adr", value])).toThrow(/--skip-adr/);
  }
  expect(() => parseBatchArgs([...BASE, "--skip-adr", "0"])).toThrow(
    "--skip-adr must be a positive integer.",
  );
});

// Usefulness: a bad step budget is refused before any store or child exists.
test("an invalid --max-steps is a usage error", () => {
  expect(() => parseBatchArgs([...BASE].map((v) => (v === "10" ? "0" : v)))).toThrow(
    "--max-steps must be a positive integer.",
  );
});

// Usefulness: --max-steps is required, so a missing budget is never defaulted silently.
test("missing --max-steps is a usage error", () => {
  expect(() =>
    parseBatchArgs(BASE.filter((value) => value !== "--max-steps" && value !== "10")),
  ).toThrow("Missing required --max-steps.");
});

// Usefulness: every newly accepted model and effort value parses with no warning.
test("the newly accepted model and effort values parse with no warning", () => {
  const cases = [
    ["claude", "--worker-model", "fable"],
    ["claude", "--worker-effort", "xhigh"],
    ["copilot", "--worker-model", "auto"],
    ["copilot", "--worker-effort", "none"],
    ["copilot", "--worker-effort", "minimal"],
    ["copilot", "--worker-effort", "xhigh"],
    ["copilot", "--worker-effort", "max"],
    ["agy", "--worker-effort", "xhigh"],
    ["agy", "--worker-effort", "max"],
    ["muse", "--worker-model", "muse-ember-1.1"],
    ["muse", "--worker-effort", "none"],
    ["muse", "--worker-effort", "minimal"],
    ["muse", "--worker-effort", "low"],
    ["muse", "--worker-effort", "medium"],
    ["muse", "--worker-effort", "high"],
    ["muse", "--worker-effort", "xhigh"],
    ["muse", "--worker-effort", "max"],
    ["muse", "--worker-effort", "ultra"],
  ];
  for (const [worker, flag, value] of cases) {
    const warnings = warningsFrom(() =>
      parseBatchArgs([...BASE.map((v) => (v === "claude" ? worker : v)), flag, value]),
    );
    expect(warnings).toEqual([]);
  }
});

// Usefulness: the Muse model list is the authority, so a listed model without a muse- prefix
// parses with no warning and is never refused by a name pattern before the list check.
test("a Muse model without a muse- prefix parses with no warning", () => {
  const muse = BASE.map((value) => (value === "claude" ? "muse" : value));
  const warnings = warningsFrom(() =>
    parseBatchArgs([...muse, "--worker-model", "spark-live-list-only"]),
  );
  expect(warnings).toEqual([]);
});

// Usefulness: an unknown model is accepted with one warning, and the CLI decides the value.
test("an unknown model logs one warning", () => {
  const warnings = warningsFrom(() => parseBatchArgs([...BASE, "--worker-model", "nope"]));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("Unknown worker model: nope");
});

// Usefulness: an unknown effort is accepted with one warning, and the CLI decides the value.
test("an unknown effort logs one warning", () => {
  const warnings = warningsFrom(() =>
    parseBatchArgs([...BASE, "--worker-model", "claude-sonnet-5-5", "--worker-effort", "extreme"]),
  );
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("Unknown worker effort: extreme");
});

// Usefulness: two sandbox flags that disagree are a conflict, never a silent last value.
test("conflicting sandbox flags are refused in both orders", () => {
  const codex = BASE.map((value) => (value === "agy" ? "codex" : value));
  expect(() =>
    parseBatchArgs([
      ...codex,
      "--reviewer-sandbox",
      "read-only",
      "--reviewer-sandbox",
      "workspace-write",
    ]),
  ).toThrow("--reviewer-sandbox workspace-write conflicts with --reviewer-sandbox read-only.");
  expect(() =>
    parseBatchArgs([...codex, "--reviewer-workspace-write", "--reviewer-sandbox", "read-only"]),
  ).toThrow("--reviewer-workspace-write conflicts with --reviewer-sandbox read-only.");
});

// Usefulness: an inline value on the sandbox alias is refused before the sandbox conflict.
test("an inline value on the sandbox alias wins over a conflict", () => {
  const codex = BASE.map((value) => (value === "agy" ? "codex" : value));
  expect(() =>
    parseBatchArgs([
      ...codex,
      "--reviewer-sandbox",
      "read-only",
      "--reviewer-workspace-write=true",
    ]),
  ).toThrow("--reviewer-workspace-write does not take a value.");
});

// Usefulness: an unsupported agent is refused with the headless wording.
test("an unknown agent is a usage error", () => {
  expect(() => parseBatchArgs([...BASE].map((v) => (v === "agy" ? "nope" : v)))).toThrow(
    "Unsupported reviewer: nope",
  );
});

// Usefulness: an effort without a model is refused by the shared role parser.
test("an effort without a model is a usage error", () => {
  expect(() =>
    parseBatchArgs([
      ...BASE.map((v) => (v === "claude" ? "opencode" : v)),
      "--worker-effort",
      "high",
    ]),
  ).toThrow("--worker-effort requires --worker-model for opencode.");
});

// Usefulness: a fallback model or effort without its CLI would change nothing, so it is refused
// before any state write. Not redundant: no other test covers the orphan fallback flags.
test("a fallback model or effort without --fallback-reviewer is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--fallback-reviewer-model", "claude-sonnet-5-5"])).toThrow(
    "--fallback-reviewer-model requires --fallback-reviewer.",
  );
  expect(() => parseBatchArgs([...BASE, "--fallback-reviewer-effort", "high"])).toThrow(
    "--fallback-reviewer-effort requires --fallback-reviewer.",
  );
});

// Usefulness: the fallback must use another reviewer, because the same prompt is never resent to
// the reviewer that refused. Not redundant: no other test compares the two reviewers.
test("a fallback reviewer with the primary CLI and model is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--fallback-reviewer", "agy"])).toThrow(
    "The fallback reviewer CLI and model must differ from the reviewer.",
  );
  expect(() =>
    parseBatchArgs([
      ...BASE,
      "--reviewer-model",
      "gemini-3-pro",
      "--fallback-reviewer",
      "agy",
      "--fallback-reviewer-model",
      "gemini-3-pro",
    ]),
  ).toThrow("The fallback reviewer CLI and model must differ from the reviewer.");
  const options = parseBatchArgs([
    ...BASE,
    "--reviewer-model",
    "gemini-3-pro",
    "--fallback-reviewer",
    "agy",
    "--fallback-reviewer-model",
    "gemini-3-flash",
  ]);
  expect(options.fallbackReviewer).toBe("agy");
  expect(options.fallbackReviewerModel).toBe("gemini-3-flash");
});

// Usefulness: the fallback reviewer gets the same OpenCode pair rule as the primary reviewer, so
// an effort without a model cannot reach a child. Not redundant: no other test covers that pair.
test("a fallback effort without a model is a usage error", () => {
  expect(() =>
    parseBatchArgs([
      ...BASE,
      "--fallback-reviewer",
      "opencode",
      "--fallback-reviewer-effort",
      "high",
    ]),
  ).toThrow("--fallback-reviewer-effort requires --fallback-reviewer-model for opencode.");
});

// Usefulness: an unsupported fallback CLI is refused with the same wording as a primary reviewer.
// Not redundant: the fallback CLI has its own validation path.
test("an unknown fallback reviewer is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--fallback-reviewer", "nope"])).toThrow(
    "Unsupported fallback-reviewer: nope",
  );
});

// Usefulness: a stored Codex containment cannot move to a non-Codex fallback, so the start is
// refused and names the sandbox flag. Not redundant: no other test covers this pair.
test("a stored sandbox with a non-Codex fallback is a usage error", () => {
  const codex = BASE.map((value) => (value === "agy" ? "codex" : value));
  expect(() =>
    parseBatchArgs([...codex, "--reviewer-sandbox", "read-only", "--fallback-reviewer", "claude"]),
  ).toThrow("--reviewer-sandbox");
  expect(() =>
    parseBatchArgs([...codex, "--reviewer-workspace-write", "--fallback-reviewer", "claude"]),
  ).toThrow("--reviewer-sandbox");
  const options = parseBatchArgs([
    ...codex,
    "--reviewer-sandbox",
    "read-only",
    "--fallback-reviewer",
    "codex",
    "--fallback-reviewer-model",
    "gpt-5",
  ]);
  expect(options.fallbackReviewer).toBe("codex");
});

// Usefulness: a fallback worker model needs a worker CLI whose adapter reports a refused model,
// differs from the primary worker model, and keeps the OpenCode variant rule with the stored
// worker effort.
test("a fallback worker model is validated like the worker model", () => {
  const opencode = BASE.map((value) => (value === "claude" ? "opencode" : value));
  const options = parseBatchArgs([
    ...opencode,
    "--worker-model",
    "p/m1",
    "--worker-effort",
    "high",
    "--fallback-worker-model",
    "p/m2",
  ]);
  expect(options.fallbackWorkerModel).toBe("p/m2");
  expect(() => parseBatchArgs([...BASE, "--fallback-worker-model", "m"])).toThrow(
    "--fallback-worker-model is not supported for --worker claude",
  );
  const copilot = BASE.map((value) => (value === "claude" ? "copilot" : value));
  expect(
    parseBatchArgs([
      ...copilot,
      "--worker-model",
      "gpt-5.4",
      "--fallback-worker-model",
      "gpt-5.4-mini",
    ]).fallbackWorkerModel,
  ).toBe("gpt-5.4-mini");
  const muse = BASE.map((value) => (value === "claude" ? "muse" : value));
  expect(
    parseBatchArgs([
      ...muse,
      "--worker-model",
      "muse-ember-1.1",
      "--fallback-worker-model",
      "muse-spark-1.3",
    ]).fallbackWorkerModel,
  ).toBe("muse-spark-1.3");
  expect(() =>
    parseBatchArgs([
      ...opencode,
      "--worker-model",
      "p/old#high",
      "--fallback-worker-model",
      "p/old#low",
    ]),
  ).toThrow("The fallback worker model must differ from the worker model.");
  const codex = BASE.map((value) => (value === "claude" ? "codex" : value));
  expect(
    parseBatchArgs([
      ...codex,
      "--worker-model",
      "gpt-old#high",
      "--fallback-worker-model",
      "gpt-old#low",
    ]).fallbackWorkerModel,
  ).toBe("gpt-old#low");
  expect(() =>
    parseBatchArgs([...opencode, "--worker-model", "p/m1", "--fallback-worker-model", "p/m1"]),
  ).toThrow("The fallback worker model must differ from the worker model.");
  expect(() =>
    parseBatchArgs([
      ...opencode,
      "--worker-model",
      "p/m1",
      "--worker-effort",
      "high",
      "--fallback-worker-model",
      "p/m2#low",
    ]),
  ).toThrow("--worker-effort");
});

// Usefulness: the runtime selects no issue, so an empty set is refused.
test("an empty selection is a usage error", () => {
  expect(() =>
    parseBatchArgs(BASE.filter((value, i) => value !== "--issue" && BASE[i - 1] !== "--issue")),
  ).toThrow("Missing required --issue, --from-audit, or --items-file.");
});

// Usefulness: a duplicate issue would launch one issue twice in one batch.
test("a duplicate issue is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--issue", "1"])).toThrow("Duplicate --issue: 1.");
});

// Usefulness: an audit id supplies the whole selection, so no explicit --issue is required.
test("--from-audit replaces the required --issue list", () => {
  const options = parseBatchArgs([
    ...BASE.filter((value, i) => value !== "--issue" && BASE[i - 1] !== "--issue"),
    "--from-audit",
    "20260101-000000-abcd1234",
  ]);
  expect(options.fromAudit).toBe("20260101-000000-abcd1234");
  expect(options.issues).toEqual([]);
});

// Usefulness: a frozen audit set and explicit issues in one command mix two selections.
test("--from-audit and --issue are mutually exclusive", () => {
  expect(() => parseBatchArgs([...BASE, "--from-audit", "20260101-000000-abcd1234"])).toThrow(
    "--from-audit cannot be combined with --issue.",
  );
});

// Usefulness: an unknown placeholder would render literal text into a child task.
test("an unknown task placeholder is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--task-template", "Do {issue} for {owner}"])).toThrow(
    "Unknown task placeholder: {owner}.",
  );
});

// Usefulness: a template without {issue} cannot identify the work.
test("a task template without {issue} is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--task-template", "Do {title}"])).toThrow(
    "The task template must hold {issue}.",
  );
});

// Usefulness: the doubled brace is the escape that lets a template quote a literal brace word, so
// the parser must not read it as an unknown placeholder.
test("a doubled brace in a task template is accepted", () => {
  const options = parseBatchArgs([
    ...BASE,
    "--task-template",
    "Do {issue} with {{mg}} and \\d{{2,4}}",
  ]);
  expect(options.taskTemplate).toBe("Do {issue} with {{mg}} and \\d{{2,4}}");
});

// Usefulness: the refusal must tell the parent how to write the literal brace word it wanted.
test("the unknown task placeholder refusal names the doubled-brace escape", () => {
  expect(() => parseBatchArgs([...BASE, "--task-template", "Do {issue} for {owner}"])).toThrow(
    "{{owner}}",
  );
});

// Usefulness: an escaped {issue} is literal text, so a template that relies on it cannot identify
// the issue.
test("a task template whose only issue placeholder is escaped is a usage error", () => {
  expect(() => parseBatchArgs([...BASE, "--task-template", "Do {{issue}}"])).toThrow(
    "The task template must hold {issue}.",
  );
});

// Usefulness: the CLI accepts every documented setting and records the default template.
test("every documented setting parses", () => {
  const options = parseBatchArgs([
    ...BASE.map((v) => (v === "agy" ? "codex" : v)),
    "--base",
    "main",
    "--work-tree-root",
    "/tmp/batch-root",
    "--task-template",
    "{issue} {title} {branch} {repo}",
    "--setup-cmd",
    "pnpm install",
    "--setup-timeout",
    "60",
    "--test-cmd",
    "pnpm test",
    "--test-cmd-timeout",
    "120",
    "--timeout",
    "60",
    "--skip-adr",
    "8",
    "--reviewer-sandbox",
    "read-only",
    "--worker-model",
    "claude-sonnet-5-5",
    "--worker-effort",
    "high",
    "--orchestrator-model",
    "gpt-5",
    "--reviewer-effort",
    "low",
    "--trial-merge",
  ]);
  expect(options.loops).toBe(2);
  expect(options.maxSteps).toBe(10);
  expect(options.taskTemplate).toBe("{issue} {title} {branch} {repo}");
  expect(options.workerModel).toBe("claude-sonnet-5-5");
  expect(options.reviewerSandbox).toBe("read-only");
  expect(options.skipAdr).toEqual([8]);
  expect(options.trialMerge).toBe(true);
});

// Usefulness: trial merge is off unless the owner opts in, so a default batch merges nothing.
test("--trial-merge is off by default", () => {
  expect(parseBatchArgs(BASE).trialMerge).toBe(false);
});

// Usefulness: issue #2158 asks for a separate all-pull-request opt-in, so both flags parse alone.
test("--trial-merge-all is a separate opt-in flag", () => {
  const all = parseBatchArgs([...BASE, "--trial-merge-all"]);
  expect(all.trialMerge).toBe(false);
  expect(all.trialMergeAll).toBe(true);
  expect(parseBatchArgs(BASE).trialMergeAll).toBe(false);
});

// Usefulness: issue #2158 accepts both flags together, and the all-pull-request mode wins.
test("both trial merge flags parse and preserve the all mode", () => {
  const options = parseBatchArgs([...BASE, "--trial-merge", "--trial-merge-all"]);
  expect(options.trialMerge).toBe(true);
  expect(options.trialMergeAll).toBe(true);
});

// Usefulness: the default template names the issue, the branch push, and the closing PR.
test("the default task template names the delivery commands", () => {
  const options = parseBatchArgs(BASE);
  expect(options.taskTemplate).toContain("{issue}");
  expect(options.taskTemplate).toContain("git push -u origin {branch}");
  expect(options.taskTemplate).toContain("Closes #{issue}");
});

// Usefulness: a template can pass the GitHub OWNER/NAME to `gh --repo` even when --repo is a
// local path, which `gh` does not accept.
test("a {repoSlug} template renders the GitHub name of a local-path repository", async () => {
  const repo = await sharedSlugRepo();
  const gh = async () => ({
    status: 0,
    stdout: JSON.stringify({
      nameWithOwner: "owner/name",
      defaultBranchRef: { name: "main" },
    }),
    stderr: "",
  });
  const prepared = await prepareBatch(
    args({ repo, taskTemplate: "Work {issue} of {repoSlug} at {repo}" }),
    { gh },
  );
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  expect(taskTextFor({ item, loop: null, prepared, title: "A title", branch: "work/1" })).toBe(
    `Work 1 of owner/name at ${prepared.repo}`,
  );
});

// Usefulness: a template that names {repoSlug} must refuse to launch when the repository name
// cannot be read, so no task reaches a worker with an empty or wrong value.
test("a {repoSlug} template fails when the repository name read fails", async () => {
  const repo = await sharedSlugRepo();
  const gh = async () => ({ status: 1, stdout: "", stderr: "not found" });
  await expect(
    prepareBatch(args({ repo, taskTemplate: "Work {issue} of {repoSlug}" }), { gh }),
  ).rejects.toThrow("The GitHub repository name read failed: not found");
});

// Usefulness: an HTTPS origin can hold a credential in its userinfo, and neither gh nor a refusal
// may receive or show it.
test("a credentialed origin URL never reaches gh or an error", async () => {
  const repo = await sharedSlugRepo();
  const calls = [];
  const gh = async (argv) => {
    calls.push(argv);
    return { status: 1, stdout: "", stderr: "not found" };
  };
  let failure;
  try {
    await prepareBatch(args({ repo, taskTemplate: "Work {issue} of {repoSlug}" }), { gh });
  } catch (err) {
    failure = err;
  }
  expect(failure).toMatchObject({ usage: true });
  expect(failure.message).not.toContain("secret");
  expect(JSON.stringify(calls)).not.toContain("secret");
  expect(calls[0]).toContain("github.com/owner/name");
});

// Usefulness: gh chooses its own default remote, so {repoSlug} must name the origin remote that
// batch preparation reads the base branch from.
test("a {repoSlug} template reads the GitHub name of the origin remote", async () => {
  const repo = await createTempRepo();
  try {
    await execa("git", ["remote", "add", "origin", "https://github.com/base-owner/base-repo.git"], {
      cwd: repo,
    });
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: repo,
    });
    const seen = [];
    const gh = async (argv) => {
      seen.push(argv);
      const slug =
        argv[2] === "github.com/base-owner/base-repo" ? "base-owner/base-repo" : "cli/cli";
      return {
        status: 0,
        stdout: JSON.stringify({ nameWithOwner: slug, defaultBranchRef: { name: "main" } }),
        stderr: "",
      };
    };
    const prepared = await prepareBatch(
      args({ repo, taskTemplate: "Work {issue} of {repoSlug}" }),
      { gh },
    );
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    expect(taskTextFor({ item, loop: null, prepared, title: "A title", branch: "work/1" })).toBe(
      "Work 1 of base-owner/base-repo",
    );
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a repository read that stalls must end at the batch read bound and leave no state,
// because the start or resume preflight runs before the supervisor installs its guard.
test("a stalled {repoSlug} read ends at the read bound", async () => {
  const repo = await sharedSlugRepo();
  const reply = {
    status: 0,
    stdout: JSON.stringify({
      nameWithOwner: "owner/name",
      defaultBranchRef: { name: "main" },
    }),
    stderr: "",
  };
  let aborted = false;
  const gh = (argv, cwd, options = {}) =>
    new Promise((resolve) => {
      const done = () => resolve({ ...reply, timedOut: true });
      const timer = setTimeout(done, 300);
      options.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          clearTimeout(timer);
          done();
        },
        { once: true },
      );
    });
  await expect(
    prepareBatch(args({ repo, taskTemplate: "Work {issue} of {repoSlug}" }), {
      gh,
      ghTimeoutMs: 20,
    }),
  ).rejects.toMatchObject({
    usage: true,
    message: expect.stringMatching(/timed out|reached its bound/),
  });
  expect(aborted).toBe(true);
  const root = join(dirname(repo), `${basename(repo)}-batch-preview`);
  await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a batch whose template names no {repoSlug} performs no repository read, so the
// default template keeps its launch cost.
test("a template without {repoSlug} performs no repository read", async () => {
  const { main } = await sharedBatchRepo();
  let calls = 0;
  const gh = async () => {
    calls += 1;
    throw new Error("no repository read expected");
  };
  await prepareBatch(args({ repo: main, taskTemplate: "Work {issue}" }), { gh });
  expect(calls).toBe(0);
});

// Usefulness: --repo must name the main work tree, and the refusal names it.
test("a linked work tree as --repo is refused with the main work tree", async () => {
  const { base, main } = await sharedBatchRepo();
  await expect(prepareBatch(args({ repo: base }), {})).rejects.toThrow(
    `--repo must name the main work tree (${await canonicalPath(main)}).`,
  );
});

// Usefulness: a work-tree root inside any Git work tree would put batch state in a reviewed tree.
test("a work-tree root inside a Git work tree is refused", async () => {
  const { main } = await sharedBatchRepo();
  await expect(
    prepareBatch(args({ repo: main, workTreeRoot: join(main, "nested") }), {}),
  ).rejects.toThrow("The work-tree root must lie outside every Git work tree.");
});

// One immutable repository for the file. Each case only reads it, so no case runs git init or a
// worktree registration of its own.
let sharedRepoPromise;
function sharedBatchRepo() {
  sharedRepoPromise ??= (async () => {
    const main = await createTempRepo();
    // One remote default branch, so the base check resolves.
    await execa("git", ["remote", "add", "origin", main], { cwd: main });
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: main });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: main,
    });
    const linked = `${main}-linked`;
    await execa("git", ["worktree", "add", "-b", "batch-check", linked], { cwd: main });
    await mkdir(join(main, "docs"), { recursive: true });
    await writeFile(join(main, "docs", "keep.txt"), "keep" + String.fromCharCode(10));
    return { base: linked, main };
  })();
  return sharedRepoPromise;
}

// One immutable repository with a GitHub origin for the slug cases. The userinfo is synthetic and
// exercises the credential path without holding a real secret.
let slugRepoPromise;
function sharedSlugRepo() {
  slugRepoPromise ??= (async () => {
    const repo = await createTempRepo();
    await execa(
      "git",
      ["remote", "add", "origin", "https://user:secret@github.com/owner/name.git"],
      { cwd: repo },
    );
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: repo,
    });
    return repo;
  })();
  return slugRepoPromise;
}

afterAll(async () => {
  const repo = await sharedRepoPromise;
  if (repo) {
    await removePath(repo.base);
    await removePath(repo.main);
    sharedRepoPromise = undefined;
  }
  const slugRepo = await slugRepoPromise;
  if (slugRepo) {
    await removePath(slugRepo);
    slugRepoPromise = undefined;
  }
});

// Usefulness: a work-tree root reached through a directory link is still inside the work tree.
test("a work-tree root under a linked alias of the work tree is refused", async () => {
  const { main } = await sharedBatchRepo();
  const aliasParent = await mkdtemp(join(tmpdir(), "batch-alias-"));
  const alias = join(aliasParent, "alias");
  try {
    await symlink(main, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(
      prepareBatch(args({ repo: main, workTreeRoot: join(alias, "nested") }), {}),
    ).rejects.toThrow("The work-tree root must lie outside every Git work tree.");
  } finally {
    await removePath(aliasParent);
  }
});

// Usefulness: a model and effort warning resolves the agent alias to its kind.
test("an alias still warns on the model and effort", () => {
  const aliasBase = BASE.map((v) => (v === "agy" ? "antigravity" : v));
  const effortWarnings = warningsFrom(() =>
    parseBatchArgs([...aliasBase, "--reviewer-effort", "hgh"]),
  );
  expect(effortWarnings).toEqual([expect.stringContaining("Unknown reviewer effort: hgh")]);
  const modelWarnings = warningsFrom(() =>
    parseBatchArgs([...aliasBase, "--reviewer-model", "nope"]),
  );
  expect(modelWarnings).toEqual([expect.stringContaining("Unknown reviewer model: nope")]);
});

// Usefulness: a work-tree root inside any repository, not only the target, is refused.
test("a work-tree root inside another Git work tree is refused", async () => {
  const repo = await sharedBatchRepo();
  const other = await createTempRepo();
  try {
    await expect(
      prepareBatch(args({ repo: repo.main, workTreeRoot: join(other, "nested") }), {}),
    ).rejects.toThrow("The work-tree root must lie outside every Git work tree.");
  } finally {
    await removePath(other);
  }
});

// Usefulness: the merged refusal keeps the runs-root text, so a user reads which root is refused.
test("the merged refusal names the runs root", async () => {
  const { main } = await sharedBatchRepo();
  const gitRun = async () => main;
  await expect(
    refuseRootInGitWorkTree(join(main, "runs"), "runs root", { gitRun }),
  ).rejects.toThrow("The runs root must lie outside every Git work tree.");
});

// Usefulness: the merged ancestor walk still refuses an existing file as the work-tree root.
test("a file as the work-tree root is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-root-file-"));
  const file = join(dir, "root.txt");
  await writeFile(file, "x");
  try {
    await expect(assertWritableDirectory(file, "batch")).rejects.toThrow(
      "The work-tree root is not a directory the batch can write.",
    );
  } finally {
    await removePath(dir);
  }
});

// Usefulness: verifies batch start defaults the report format to json, so a new batch passes json to every child.
test("--report-format is parsed and validated", () => {
  expect(parseBatchArgs(BASE).reportFormat).toBe("json");
  expect(parseBatchArgs([...BASE, "--report-format", "json"]).reportFormat).toBe("json");
  expect(() => parseBatchArgs([...BASE, "--report-format", "markdown"])).toThrow(
    "--report-format must be one of json, got: markdown",
  );
  expect(() => parseBatchArgs([...BASE, "--report-format", "yaml"])).toThrow(
    "--report-format must be one of json, got: yaml",
  );
});

// Usefulness: verifies batch start accepts the worker shell policy for a supported worker CLI, so a
// batch of read-only work can ask for the enforced denial (ADR 0247).
test("--worker-no-shell is accepted for a supported worker CLI", () => {
  expect(parseBatchArgs(BASE).workerNoShell).toBe(false);
  expect(parseBatchArgs([...BASE, "--worker-no-shell"]).workerNoShell).toBe(true);
  const copilot = BASE.map((value) => (value === "claude" ? "copilot" : value));
  expect(parseBatchArgs([...copilot, "--worker-no-shell"]).workerNoShell).toBe(true);
});

// Usefulness: verifies batch start refuses a worker CLI whose shell denial the runtime cannot prove
// before any batch state is written or any child starts (ADR 0243 decision 3, ADR 0247).
test("--worker-no-shell is refused for codex, agy, and muse", () => {
  for (const cli of ["codex", "agy", "muse"]) {
    const flags = BASE.map((value) => (value === "claude" ? cli : value));
    expect(() => parseBatchArgs([...flags, "--worker-no-shell"])).toThrow(
      `--worker-no-shell is not supported for --worker ${cli}`,
    );
  }
});

// Usefulness: verifies batch start accepts the worker browser policy for a supported worker CLI, so
// a batch of read-only work can ask for the enforced browser denial (ADR 0249).
test("--worker-no-browser is accepted for a supported worker CLI", () => {
  expect(parseBatchArgs(BASE).workerNoBrowser).toBe(false);
  expect(parseBatchArgs([...BASE, "--worker-no-browser"]).workerNoBrowser).toBe(true);
  const copilot = BASE.map((value) => (value === "claude" ? "copilot" : value));
  expect(parseBatchArgs([...copilot, "--worker-no-browser"]).workerNoBrowser).toBe(true);
  const opencode = BASE.map((value) => (value === "claude" ? "opencode" : value));
  expect(parseBatchArgs([...opencode, "--worker-no-browser"]).workerNoBrowser).toBe(true);
});

// Usefulness: verifies batch start refuses a worker CLI whose browser denial the runtime cannot
// prove before any batch state is written or any child starts (ADR 0244 decision 5, ADR 0249,
// ADR 0250).
test("--worker-no-browser is refused for codex, agy, and muse", () => {
  for (const cli of ["codex", "agy", "muse"]) {
    const flags = BASE.map((value) => (value === "claude" ? cli : value));
    expect(() => parseBatchArgs([...flags, "--worker-no-browser"])).toThrow(
      `--worker-no-browser is not supported for --worker ${cli}`,
    );
  }
});

const ALL_CLAUDE = BASE.map((value) => (value === "codex" || value === "agy" ? "claude" : value));

// Usefulness: verifies batch start normalizes and stores the isolation list for claude roles.
test("--isolate-roles is accepted for claude roles and normalized", () => {
  expect(parseBatchArgs(BASE).isolateRoles).toEqual([]);
  expect(
    parseBatchArgs([...ALL_CLAUDE, "--isolate-roles", "reviewer, worker, worker"]).isolateRoles,
  ).toEqual(["worker", "reviewer"]);
  expect(
    parseBatchArgs([...ALL_CLAUDE, "--isolate-roles", "reviewer,orchestrator,worker"]).isolateRoles,
  ).toEqual(["orchestrator", "worker", "reviewer"]);
});

// Usefulness: verifies batch start refuses each named role CLI without a verified isolation form.
test("--isolate-roles refuses an unverified CLI for each named role", () => {
  const cases = [
    [BASE, "orchestrator", "codex"],
    [BASE.map((value) => (value === "claude" ? "codex" : value)), "worker", "codex"],
    [BASE, "reviewer", "agy"],
  ];
  for (const [flags, role, cli] of cases) {
    expect(() => parseBatchArgs([...flags, "--isolate-roles", role])).toThrow(
      new RegExp(`${role}.*${cli}`),
    );
  }
});

// Usefulness: verifies batch start refuses a named reviewer fallback with no verified isolation form.
test("--isolate-roles refuses an unverified fallback reviewer when reviewer is named", () => {
  expect(() =>
    parseBatchArgs([...ALL_CLAUDE, "--isolate-roles", "reviewer", "--fallback-reviewer", "agy"]),
  ).toThrow(/fallback reviewer.*agy/);
  expect(() =>
    parseBatchArgs([...ALL_CLAUDE, "--isolate-roles", "worker", "--fallback-reviewer", "agy"]),
  ).not.toThrow();
});

// Usefulness: verifies batch start refuses an empty list, empty name, or unknown role with accepted names.
test("--isolate-roles refuses an empty list, empty name, or unknown role in batch", () => {
  for (const value of ["", "worker,", "bogus"]) {
    expect(() => parseBatchArgs([...ALL_CLAUDE, "--isolate-roles", value])).toThrow(
      /orchestrator, worker, reviewer/,
    );
  }
});

const OLD_GIT =
  "git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.25.1";

/** An `execBounded` double: the list read exits with `exitCode`, and `git version` gives `version`. */
function listRunner(exitCode, version) {
  const calls = [];
  const runner = async (_file, args, options) => {
    calls.push({ args: args[0], cwd: options.cwd, timeoutMs: options.timeoutMs });
    return args[0] === "version"
      ? { exitCode: 0, stdout: `git version ${version}\n`, stderr: "" }
      : { exitCode, stdout: "", stderr: "fatal: simulated failure\n" };
  };
  return { runner, calls };
}

// Usefulness: verifies a batch start on an old Git names the version and does not claim that --repo
// is no work tree (#2545). Not redundant: it covers the usage refusal of the argument reader.
test("a refused work tree list on an old Git is a usage error with the version", async () => {
  const { runner } = listRunner(129, "2.25.1");

  const read = workTreeEntries("/repo", (args, cwd) => gitOrThrow(args, cwd, { runner }));

  await expect(read).rejects.toMatchObject({ message: OLD_GIT, usage: true });
});

// Usefulness: verifies every other list failure keeps the --repo prefix and text (#2545). Not
// redundant: the case above covers only the old Git.
test.each([
  [128, "2.25.1"],
  [129, "2.36.0"],
])("a work tree list exit %i on Git %s keeps the --repo refusal", async (exitCode, version) => {
  const { runner } = listRunner(exitCode, version);

  const read = workTreeEntries("/repo", (args, cwd) => gitOrThrow(args, cwd, { runner }));

  await expect(read).rejects.toMatchObject({
    message: "--repo is not a Git work tree: git worktree failed: fatal: simulated failure",
    usage: true,
  });
});

// Usefulness: verifies batch start accepts --no-copy-local-files and keeps the copy on without it.
test("--no-copy-local-files turns the local file copy off", () => {
  expect(parseBatchArgs(BASE).noCopyLocalFiles).toBe(false);
  expect(parseBatchArgs([...BASE, "--no-copy-local-files"]).noCopyLocalFiles).toBe(true);
});

/** An `execBounded` double for the two base reads, with `late` replies on top of a good one. */
function baseRunner({ symbolic = {}, revision = {} }) {
  return async (_file, command) => {
    const good = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (command[0] === "symbolic-ref") return { ...good, stdout: "origin/trunk", ...symbolic };
    if (command[0] === "rev-parse" && command.includes("--verify")) {
      return { ...good, stdout: "a".repeat(40), ...revision };
    }
    return good;
  };
}

/** The shared base reads with the string-returning reader of a batch, with no Git process. */
async function preparedWith(replies) {
  const repo = await canonicalPath(await mkdtemp(join(tmpdir(), "batch-base-read-")));
  const runner = baseRunner(replies);
  const gitRun = (command, cwd) => gitOrThrow(command, cwd, { runner });
  try {
    return await prepareRepository({
      options: {},
      repo,
      entries: [{ path: repo, bare: false }],
      readText: gitRun,
      gitRun,
      noun: "batch",
      defaultRoot: `${repo}-batch`,
      rootError: "throw",
    });
  } finally {
    await removePath(repo);
  }
}

// Usefulness: issue #2614 refuses a batch start whose default-branch read gave no answer, so no
// failed read selects the base `main`.
test.each([
  [{ exitCode: 0, timedOut: true }],
  [{ exitCode: 1, timedOut: true }],
  [{ exitCode: 128 }],
  [{ exitCode: undefined }],
])("a batch refuses a failed default-branch read, %o", async (symbolic) => {
  await expect(preparedWith({ symbolic })).rejects.toMatchObject({
    usage: true,
    message: expect.stringContaining("default base read of refs/remotes/origin/HEAD failed"),
  });
});

// Usefulness: issue #2614 keeps the named default branch, and `main` when a completed read reports
// no symbolic `refs/remotes/origin/HEAD`.
test("a completed default-branch read selects the base", async () => {
  await expect(preparedWith({})).resolves.toMatchObject({ base: "trunk" });
  await expect(preparedWith({ symbolic: { exitCode: 1, stdout: "" } })).resolves.toMatchObject({
    base: "main",
  });
});

// Usefulness: issue #2614 keeps `main` for a repository with no `origin/HEAD`. One real
// end-to-end run, because only Git shows the exit code of its quiet read.
test("a repository with no origin HEAD uses the base main", async () => {
  const repo = await createTempRepo();
  try {
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    await expect(prepareBatch(args({ repo }), {})).resolves.toMatchObject({ base: "main" });
  } finally {
    await removePath(repo);
  }
});

// Usefulness: issue #2614 names a timed-out base revision read and never reports the ref missing.
test("a timed-out base revision read names the failed read", async () => {
  await expect(preparedWith({ revision: { exitCode: 0, timedOut: true } })).rejects.toMatchObject({
    usage: true,
    message: "The base read of refs/remotes/origin/trunk failed: git rev-parse failed: timed out",
  });
  await expect(preparedWith({ revision: { exitCode: 1, stdout: "" } })).rejects.toThrow(
    "--base trunk has no refs/remotes/origin/trunk.",
  );
});

// Usefulness: issue #2640 names the timeout of a work tree list read, also with stderr and a nonzero
// exit, and reads no Git version, so exit 129 on an old Git never claims the cause.
test.each([
  [{ exitCode: 0 }],
  [{ exitCode: 128, stderr: "fatal: simulated failure\n" }],
  [{ exitCode: 129, stderr: "usage: git worktree list\n" }],
])("a timed-out work tree list read %o names the timeout", async (reply) => {
  const calls = [];
  const runner = async (_file, args) => {
    calls.push(args[0]);
    return args[0] === "version"
      ? { exitCode: 0, stdout: "git version 2.25.1\n", stderr: "" }
      : { stdout: "worktree /repo\0\0", stderr: "", timedOut: true, ...reply };
  };

  const read = workTreeEntries("/repo", (args, cwd) => gitOrThrow(args, cwd, { runner }));

  await expect(read).rejects.toMatchObject({
    message: "The work tree list read of --repo timed out.",
    usage: true,
  });
  expect(calls).toEqual(["worktree"]);
});

// Usefulness: issue #2640 keeps the entries of a completed work tree list read.
test("a completed work tree list read returns its entries", async () => {
  const runner = async () => ({ exitCode: 0, stdout: "worktree /repo\0\0", stderr: "" });

  const entries = await workTreeEntries("/repo", (args, cwd) => gitOrThrow(args, cwd, { runner }));

  expect(entries.map((entry) => entry.path)).toEqual(["/repo"]);
});

// Usefulness: acceptance (ADR 0391) — batch items and template refuse over the limit and parse at it.
test("batch task inputs refuse 65,537 bytes and parse at 65,536 bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-limit-"));
  try {
    const base = [
      "--repo",
      dir,
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "2",
      "--max-steps",
      "10",
    ];
    const taskKey = () => parseBatchArgs([...base, "--items-file", join(dir, "task.json")]).items;
    await writeFile(
      join(dir, "task.json"),
      JSON.stringify([{ kind: "task", id: "t1", text: "x", task: "y".repeat(65_536) }]),
    );
    expect(taskKey()).toHaveLength(1);
    await writeFile(
      join(dir, "task.json"),
      JSON.stringify([{ kind: "task", id: "t1", text: "x", task: "y".repeat(65_537) }]),
    );
    expect(() => parseBatchArgs([...base, "--items-file", join(dir, "task.json")])).toThrow(
      /Item 1 task.*65537/,
    );
    await writeFile(
      join(dir, "task.json"),
      JSON.stringify([{ kind: "task", id: "t1", text: "z".repeat(65_537) }]),
    );
    expect(() => parseBatchArgs([...base, "--items-file", join(dir, "task.json")])).toThrow(
      /Item 1 text.*65537/,
    );
    await writeFile(
      join(dir, "task.json"),
      JSON.stringify([{ kind: "task", id: "t1", text: "é".repeat(32_769) }]),
    );
    expect(() => parseBatchArgs([...base, "--items-file", join(dir, "task.json")])).toThrow(
      /65538/,
    );
    await writeFile(
      join(dir, "task.json"),
      JSON.stringify([{ kind: "task", id: "t1", text: "z".repeat(65_536) }]),
    );
    expect(
      parseBatchArgs([...base, "--items-file", join(dir, "task.json")]).items[0].text,
    ).toHaveLength(65_536);
    expect(() =>
      parseBatchArgs([...base, "--issue", "1", "--task-template", "t".repeat(65_537)]),
    ).toThrow(/--task-template.*65537/);
    expect(
      parseBatchArgs([...base, "--issue", "1", "--task-template", `${"t".repeat(65_529)}{issue}`])
        .taskTemplate,
    ).toHaveLength(65_536);
  } finally {
    await removePath(dir);
  }
});
