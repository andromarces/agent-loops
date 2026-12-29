import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import { afterAll } from "vite-plus/test";
import { prepareBatch } from "../../src/batch/args.mjs";
import { readLoop } from "../../src/batch/store.mjs";
import { newBatchId } from "../../src/batch/supervisor.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { pageStdout } from "../gh-doubles.mjs";
import { removePath } from "../fs-helpers.mjs";
import { pollUntil, within } from "../wait-helpers.mjs";

export const BODY = ["## Problem", "Missing.", "", "## Acceptance", "", "- one check", ""].join(
  "\n",
);
export const SUMMARY = {
  changed: "a",
  verified: "b",
  deferred: "c",
  notDone: "d",
  open: "e",
  notes: "a note",
};

export function fakeGh({
  blocked = [],
  closed = new Set(),
  pulls = [],
  files = new Map(),
  unreadableFiles = new Set(),
  mismatchedFiles = new Set(),
  closingReferences = new Map(),
  closureBody = new Map(),
  closureBase = new Map(),
  closureCommits = new Map(),
  unreadableClosures = new Set(),
  malformedClosures = new Set(),
  closingCalls = [],
  rulesetsUnreadable = false,
  openPulls = [],
  unreadablePulls = false,
  foreignPullsLink = false,
  pullStates = new Map(),
  unreadablePullStates = new Set(),
  repositoryIdentity = { nameWithOwner: "o/r", defaultBranch: "main" },
} = {}) {
  return async (args) => {
    if (args[0] === "api" && args.some((arg) => arg.startsWith(".permissions.push"))) {
      return { status: 0, stdout: "true\n", stderr: "" };
    }
    if (
      rulesetsUnreadable &&
      args[0] === "repo" &&
      args[1] === "view" &&
      args.includes(".nameWithOwner")
    ) {
      return { status: 0, stdout: repositoryIdentity.nameWithOwner, stderr: "" };
    }
    if (
      rulesetsUnreadable &&
      args[0] === "api" &&
      typeof args[1] === "string" &&
      (args[1].includes("/rules/branches/") || /\/branches\/[^/]+\/protection$/.test(args[1]))
    ) {
      return {
        status: 1,
        stdout: "",
        stderr:
          "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
      };
    }
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => String(arg).includes("closingIssuesReferences"))
    ) {
      const number = Number(args[2]);
      closingCalls.push(number);
      if (unreadableClosures.has(number)) {
        return { status: 1, stdout: "", stderr: `no pull request ${args[2]}` };
      }
      if (malformedClosures.has(number)) {
        return {
          status: 0,
          stdout: JSON.stringify({ number, body: "", baseRefName: "main" }),
          stderr: "",
        };
      }
      const references = closingReferences.get(number);
      const body = closureBody.get(number);
      const commits = closureCommits.get(number);
      if (references === undefined && body === undefined && commits === undefined) {
        return { status: 1, stdout: "", stderr: `no pull request ${args[2]}` };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          number,
          closingIssuesReferences: (references ?? []).map((entry) =>
            typeof entry === "number"
              ? { number: entry, repository: { nameWithOwner: "o/r" } }
              : entry,
          ),
          body: body ?? "",
          baseRefName: closureBase.get(number) ?? "main",
        }),
        stderr: "",
      };
    }
    const commitPage = /\/pulls\/(\d+)\/commits\?per_page=100&page=(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && commitPage !== null && args[2] === undefined) {
      const number = Number(commitPage[1]);
      const page = Number(commitPage[2]);
      const messages = closureCommits.get(number) ?? [];
      const start = (page - 1) * 100;
      return {
        status: 0,
        stdout: JSON.stringify(
          messages.slice(start, start + 100).map((message) => ({ commit: { message } })),
        ),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    const pullsPage = /\/pulls\?(?:.*&)?per_page=100&page=(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && pullsPage !== null) {
      if (unreadablePulls) {
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      const page = Number(pullsPage[1]);
      const body = openPulls.slice((page - 1) * 100, page * 100);
      if (args.includes("--include")) {
        const headers = foreignPullsLink
          ? 'Link: <https://elsewhere.example/repos/o/r/pulls?page=2>; rel="next"\r\n'
          : "";
        return {
          status: 0,
          stdout: `HTTP/2.0 200 OK\r\n${headers}\r\n${JSON.stringify(body)}`,
          stderr: "",
        };
      }
      return { status: 0, stdout: JSON.stringify(body), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("state,blockedBy,body,title")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: closed.has(Number(args[2])) ? "CLOSED" : "OPEN",
            blockedBy: { nodes: blocked },
            body: BODY,
            title: "An issue title",
          }),
          stderr: "",
        };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: blocked } }), stderr: "" };
      }
      if (args.includes("body")) {
        return { status: 0, stdout: JSON.stringify({ body: BODY }), stderr: "" };
      }
      if (args.includes("title")) {
        return { status: 0, stdout: JSON.stringify({ title: "An issue title" }), stderr: "" };
      }
      if (args.includes("closedByPullRequestsReferences")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: closed.size === 0 ? "OPEN" : "CLOSED",
            closedByPullRequestsReferences: [],
          }),
          stderr: "",
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify({ state: closed.has(Number(args[2])) ? "CLOSED" : "OPEN" }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) {
      return { status: 0, stdout: JSON.stringify(pulls), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify([]), stderr: "" };
    }
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("changedFiles"))
    ) {
      const number = Number(args[2]);
      if (unreadableFiles.has(number)) {
        return { status: 1, stdout: "", stderr: `no file list for pull request ${number}` };
      }
      const count = (files.get(number) ?? []).length + (mismatchedFiles.has(number) ? 1 : 0);
      return {
        status: 0,
        stdout: JSON.stringify({
          changedFiles: count,
          headRefOid: `head-${number}`,
          baseRefOid: `base-${number}`,
        }),
        stderr: "",
      };
    }
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("headRefOid"))
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: `head-${Number(args[2])}`,
          baseRefOid: `base-${Number(args[2])}`,
        }),
        stderr: "",
      };
    }
    const pullState = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && pullState !== null) {
      const number = Number(pullState[1]);
      if (unreadablePullStates.has(number)) {
        return { status: 1, stdout: "", stderr: `no state for pull request ${number}` };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          state: pullStates.get(number) ?? "open",
          base: { ref: repositoryIdentity.defaultBranch },
          head: { sha: "0".repeat(40) },
        }),
        stderr: "",
      };
    }
    const filePage = /\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && filePage !== null && args[2] === "--include") {
      const number = Number(filePage[1]);
      if (unreadableFiles.has(number)) {
        return { status: 1, stdout: "", stderr: `no file list for pull request ${number}` };
      }
      const start = (Number(filePage[2]) - 1) * 100;
      const list = (files.get(number) ?? []).slice(start, start + 100);
      return {
        status: 0,
        stdout: pageStdout(list.map((filename) => ({ filename }))),
        stderr: "",
      };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          nameWithOwner: repositoryIdentity.nameWithOwner,
          url: `https://github.com/${repositoryIdentity.nameWithOwner}`,
          defaultBranchRef: { name: repositoryIdentity.defaultBranch },
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

export function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

// A test never shows a desktop notification. A case that reads notifications passes its own.
export const noNotify = async () => ({ spawned: false, ok: true });

// The new wait and decision cases model the work tree and the gates in process.
// No case starts a Git process after the one shared preparation.
export const fakeGitDeps = {
  // A fixture that models the work tree starts no real Git read, so it reserves nothing.
  reserveAdrNumbers: async () => new Map(),
  createWorkTree: async ({ workTree, branch }) => ({
    path: workTree,
    canonicalPath: workTree,
    dev: "1",
    ino: "1",
    branch,
  }),
  verifyWorkTree: async () => null,
  reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, requireCi: null }),
  cleanupLoop: async () => ({ removed: false, reason: "test" }),
};

/**
 * A child double that records its arguments and writes a transcript. `hold` keeps each run live
 * until the test releases it. `call.written` settles when the first transcript write finishes.
 */
export function childDouble({
  exitCode = 0,
  steps = 0,
  roles = null,
  hold = false,
  pr = null,
  undeclared = null,
  compared = null,
  summary = null,
  error = null,
  warnings = [],
  failedTurnTest = null,
  abort = null,
  reviewerRefusal = false,
  workerOkTurn = false,
  workerRefusalModel = null,
  refusalMainWorkTreeChanged = null,
  workerNoRoute = false,
  workerQuota = false,
  workerRateLimitedResetAt = null,
  rateLimitMainWorkTreeChanged = null,
  noRouteMainWorkTreeChanged = null,
  mainWorkTreeChanged = null,
  // Marks each worker result that carries `mainWorkTreeChanged` as a runtime stop (ADR 0405).
  mainWorkTreeStop = false,
  // Writes no `gate` event, and resolves the child with `childExit`, as a lost process does.
  noGate = false,
  childExit = exitCode,
  beforeWrite = null,
} = {}) {
  const calls = [];
  const pending = [];
  const spawn = async ({ args, cwd, logPath, onMessage }) => {
    const transcript = valueAfter(args, "--transcript");
    const gate = hold ? deferred() : null;
    const written = deferred();
    const call = {
      args,
      cwd,
      logPath,
      transcript,
      maxSteps: valueAfter(args, "--max-steps"),
      gate,
      written: written.promise,
      send: (message) => onMessage?.(message),
    };
    calls.push(call);
    // The gate is reachable in the same step as its call, before any awaited transcript write.
    if (gate) pending.push(gate);
    let earlier = { events: [] };
    if (args.includes("--continue-from")) {
      earlier = JSON.parse(await readFile(transcript, "utf8"));
    }
    const nextEvents =
      steps > 0
        ? [
            { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
            {
              type: "result",
              role: "worker",
              stepsUsed: steps,
              ...(mainWorkTreeChanged === null
                ? {}
                : { result: { role: "worker", status: "ok", mainWorkTreeChanged } }),
            },
          ]
        : [];
    if (reviewerRefusal) {
      nextEvents.push(
        { type: "action", action: { action: "run_reviewer" }, stepsUsed: steps },
        {
          type: "result",
          role: "reviewer",
          stepsUsed: steps + 1,
          result: { role: "reviewer", status: "error", refusal: "provider-safety" },
        },
      );
    }
    if (workerOkTurn) {
      nextEvents.push(
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            role: "worker",
            status: "ok",
            report: { conclusion: "done", why: "ok", blockers: "none" },
          },
        },
      );
    }
    if (workerRefusalModel !== null) {
      nextEvents.push(
        { type: "action", action: { action: "run_worker" }, stepsUsed: workerOkTurn ? 1 : 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: Math.max(steps, workerOkTurn ? 2 : 1),
          result: {
            role: "worker",
            status: "error",
            refusedModel: workerRefusalModel,
            ...(refusalMainWorkTreeChanged === null
              ? {}
              : { mainWorkTreeChanged: refusalMainWorkTreeChanged }),
          },
        },
      );
    }
    if (workerRateLimitedResetAt !== null) {
      nextEvents.push(
        { type: "action", action: { action: "run_worker" }, stepsUsed: workerOkTurn ? 1 : 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: Math.max(steps, workerOkTurn ? 2 : 1),
          result: {
            role: "worker",
            status: "error",
            quotaExhausted: true,
            quotaResetAt: workerRateLimitedResetAt,
            ...(rateLimitMainWorkTreeChanged === null
              ? {}
              : { mainWorkTreeChanged: rateLimitMainWorkTreeChanged }),
          },
        },
      );
    }
    if (workerNoRoute || workerQuota) {
      nextEvents.push(
        { type: "action", action: { action: "run_worker" }, stepsUsed: workerOkTurn ? 1 : 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: Math.max(steps, workerOkTurn ? 2 : 1),
          result: {
            role: "worker",
            status: "error",
            ...(workerQuota ? { quotaExhausted: true } : { transient: "no-route" }),
            ...(noRouteMainWorkTreeChanged === null
              ? {}
              : { mainWorkTreeChanged: noRouteMainWorkTreeChanged }),
          },
        },
      );
    }
    if (mainWorkTreeStop) {
      for (const event of nextEvents) {
        if (event.result?.mainWorkTreeChanged !== undefined) event.mainWorkTreeStop = true;
      }
    }
    if (beforeWrite) await beforeWrite();
    const transcriptRoles =
      roles ??
      Object.fromEntries(
        ["orchestrator", "worker", "reviewer"].map((role) => [
          role,
          {
            kind: valueAfter(args, `--${role}`),
            model: valueAfter(args, `--${role}-model`),
            effort: valueAfter(args, `--${role}-effort`),
          },
        ]),
      );
    await writeFile(
      transcript,
      JSON.stringify({
        roles: transcriptRoles,
        events: [
          ...earlier.events,
          ...(args.includes("--continue-from") ? [{ type: "continued", exitCode: 130 }] : []),
          ...nextEvents,
          ...(undeclared === null ? [] : [{ type: "pr-undeclared", pr: undeclared }]),
          ...(pr === null ? [] : [{ type: "pr-declared", pr }]),
          ...(compared === null ? [] : [{ type: "head-compare", pr: compared }]),
          ...(summary === null ? [] : [{ type: "action", action: { action: "finish", summary } }]),
          ...(abort === null
            ? []
            : [{ type: "action", action: { action: "abort", reason: abort } }]),
          ...(failedTurnTest === null
            ? []
            : [{ type: "test-run", fatal: true, testRun: failedTurnTest }]),
          ...(noGate ? [] : [{ type: "gate" }]),
        ],
        exitCode,
        error,
        warnings,
      }),
    );
    written.resolve();
    const done = gate ? gate.promise : Promise.resolve({ exitCode: childExit });
    let stopPromise = null;
    const stop = () => {
      if (!gate) return Promise.resolve();
      stopPromise ??= (async () => {
        await written.promise.catch(() => {});
        let text;
        try {
          text = await readFile(transcript, "utf8");
        } catch (err) {
          // Only teardown's missing file is tolerated. An unreadable transcript is a test error.
          if (err?.code === "ENOENT") {
            gate.resolve({ exitCode: 130 });
            return;
          }
          throw err;
        }
        const data = JSON.parse(text);
        try {
          await writeFile(transcript, JSON.stringify({ ...data, exitCode: 130 }));
        } catch (err) {
          if (err?.code === "ENOENT") {
            gate.resolve({ exitCode: 130 });
            return;
          }
          throw err;
        }
        gate.resolve({ exitCode: 130 });
      })();
      return stopPromise;
    };
    const recordStopError = (err) => {
      call.stopError = err;
    };
    return {
      pid: process.pid,
      startTime: null,
      done,
      stop,
      kill: () => void stop().catch(recordStopError),
      hardKill: () => void stop().catch(recordStopError),
      close: () => {},
    };
  };
  return { spawn, calls, pending };
}

// Waits 10 s for call `index` of `child` and its transcript write on one deadline. A timeout
// names the launch.
export async function waitForLaunch(child, index = 0) {
  const deadline = performance.now() + 10_000;
  const timeout = () => new Error(`child launch ${index} was not ready within 10000 ms.`);
  let call;
  try {
    call = await pollUntil(() => child.calls[index], deadline - performance.now());
  } catch {
    throw timeout();
  }
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timeout();
  try {
    await within(call.written, remaining, `launch ${index}`);
  } catch {
    throw timeout();
  }
  return call;
}

// A freed slot can launch the next issue before the finished loop's state is written. Wait for
// the status, not a later child's call.
export async function waitForStatus(runsRoot, batchId, issue, status) {
  return pollUntil(async () => {
    const loop = await readLoop(runsRoot, batchId, issue);
    return loop?.status === status ? loop : undefined;
  }, 10_000);
}

// The running checkpoint is written before the child is spawned. A control sent at that point has
// no live child, so the supervisor applies it directly and ends the launch instead of cancelling a
// child. Wait for the recorded pid, which is written after the supervisor registers the handle.
// The loop checks the deadline before each read and races the read against the remaining budget. A
// result that settles after the deadline is refused. A checkpoint read error surfaces unchanged; a
// missing checkpoint is null until its first write.
export async function waitForRunningChild(runsRoot, batchId, issue) {
  const deadline = performance.now() + 10_000;
  let last = null;
  const timeout = () =>
    new Error(
      `the child of item ${issue} was not registered within 10000 ms (last status ${last?.status ?? "missing"}, pid ${last?.pid ?? "missing"}).`,
    );
  for (;;) {
    if (performance.now() >= deadline) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const stalled = new Error("the checkpoint read did not settle");
    let timer;
    let value;
    try {
      value = await Promise.race([
        readLoop(runsRoot, batchId, issue),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(stalled), remaining);
        }),
      ]);
    } catch (error) {
      if (error === stalled || performance.now() >= deadline) throw timeout();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    last = value;
    if (performance.now() >= deadline) throw timeout();
    if (last?.status === "running" && last.pid != null) return last;
    const left = deadline - performance.now();
    if (left <= 0) break;
    await delay(Math.min(25, left));
  }
  throw timeout();
}

// Top-level entries of `.git` that a bare remote does not hold.
const NOT_IN_BARE = new Set(["COMMIT_EDITMSG", "index", "logs"]);

// One immutable repository and bare remote for the file. Each case gets its own work-tree root
// and batch id. The setup starts no Git process: the bare remote is a copy of the `.git` of the
// template copy, and the remote state is written by file.
export const roots = [];
let sharedRepo;
export async function batchRepo() {
  if (sharedRepo) return sharedRepo;
  const main = await createTempRepo();
  const gitDir = join(main, ".git");
  const headRef = await readFile(join(gitDir, "HEAD"), "utf8");
  const base = headRef.trim().replace("ref: refs/heads/", "");
  // known-limit: files ref backend only, which the global setup selects for the template. Another
  // backend has no loose ref file, so this read throws.
  const head = await readFile(join(gitDir, "refs", "heads", base), "utf8");
  const remote = await mkdtemp(join(tmpdir(), "batch-it-remote-"));
  // Entry by entry, so a ref that has the name of an excluded entry stays.
  for (const entry of await readdir(gitDir)) {
    if (!NOT_IN_BARE.has(entry)) {
      await cp(join(gitDir, entry), join(remote, entry), { recursive: true });
    }
  }
  // A bare repository holds no user or maintenance settings and no reflog setting. `[extensions]`
  // names the object format.
  const config = await readFile(join(gitDir, "config"), "utf8");
  const kept = config
    .split(/^(?=\[)/m)
    .filter((section) => /^\[(core|extensions)\]/.test(section))
    .join("");
  await writeFile(
    join(remote, "config"),
    kept.replace(/^\s*logallrefupdates.*\n/m, "").replace("bare = false", "bare = true"),
  );
  // The quoted JSON form is a valid Git config value and subsection name: it escapes `\` and `"`,
  // and a `#` or `;` inside it starts no comment.
  await appendFile(
    join(gitDir, "config"),
    `[remote "origin"]\n\turl = ${JSON.stringify(remote)}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` +
      `[branch ${JSON.stringify(base)}]\n\tremote = origin\n\tmerge = ${JSON.stringify(`refs/heads/${base}`)}\n`,
  );
  const tracking = join(gitDir, "refs", "remotes", "origin");
  // A base name with `/` needs its parent directory.
  await mkdir(dirname(join(tracking, base)), { recursive: true });
  await writeFile(join(tracking, base), head);
  await writeFile(join(tracking, "HEAD"), `ref: refs/remotes/origin/${base}\n`);
  sharedRepo = { main, remote, base };
  return sharedRepo;
}

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  if (sharedRepo) {
    await removePath(sharedRepo.remote);
    await removePath(sharedRepo.main);
    sharedRepo = undefined;
  }
});

export async function preparedFor({ main, base }, issues, overrides = {}) {
  const id = overrides.id ?? newBatchId();
  const root = await mkdtemp(join(tmpdir(), "batch-it-root-"));
  roots.push(root);
  return prepareBatch({
    id,
    repo: main,
    issues,
    base,
    workTreeRoot: root,
    loops: issues.length,
    maxSteps: 10,
    setupCmd: null,
    setupTimeout: 600,
    taskTemplate: "Work {issue} {title} on {branch} in {repo}",
    timeout: 3600,
    reviewerSandbox: null,
    orchestrator: "codex",
    worker: "claude",
    reviewer: "agy",
    orchestratorModel: null,
    workerModel: null,
    reviewerModel: null,
    orchestratorEffort: null,
    workerEffort: null,
    reviewerEffort: null,
    ...overrides,
  });
}

export async function pushLoop(prepared, issue = 1) {
  const workTree = join(prepared.workTreeRoot, `issue-${issue}`);
  const branch = `batch/${prepared.id}/${issue}`;
  await execa("git", ["push", "-u", "origin", branch], { cwd: workTree });
}

// The shared repository and remote are removed once for the file. Each case removes only the
// work-tree root it created, at `afterAll`, so no case depends on another case's teardown.
export async function cleanupRepo() {}

// One prepared repository serves the new wait cases. Each case gets its own work-tree root.
let sharedWait;
export async function waitPrepared(issues, overrides = {}) {
  if (!sharedWait) {
    const repo = await batchRepo();
    sharedWait = await preparedFor(repo, [1]);
  }
  const id = newBatchId();
  return {
    ...sharedWait,
    id,
    issues,
    loops: overrides.loops ?? issues.length,
    workTreeRoot: join(sharedWait.workTreeRoot, `case-${id}`),
    ...overrides,
  };
}
