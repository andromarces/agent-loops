// Argument parsing and pre-write validation for `agent-loop batch` (ADR 0106).
// The runtime validates explicit values only: it reads no request and prompts for nothing.
import { readFileSync } from "node:fs";
import { access, constants, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { supportedAgents } from "../agents/index.mjs";
import { agentHas, normalizeAgent } from "../lib/agent-kinds.mjs";
import { CONTEXT_LIMIT_FLAG, readContextLimit } from "../lib/context-limit.mjs";
import {
  isolateCliRefusal,
  isolateRolesRefusal,
  parseIsolateRoles,
} from "../lib/isolate-roles.mjs";
import { workerNoBrowserRefusal } from "../lib/worker-no-browser.mjs";
import { workerNoShellRefusal } from "../lib/worker-no-shell.mjs";
import {
  DEFAULT_SETUP_TIMEOUT,
  DEFAULT_TIMEOUT,
  fallbackWorkerModelError,
  initRefusal,
  openCodeOptionsError,
  readNonNegativeInt,
  readPositiveInt,
  readReportFormat,
  REVIEWER_SANDBOX_FLAG_MODES,
  ROLE_KINDS,
  roleFlags,
  setReviewerSandbox,
  STOP_FLAG_WALK,
  walkFlags,
} from "../lib/args.mjs";
import { canonicalPath, isInside } from "../lib/canonical-path.mjs";
import { boundedRunner } from "../lib/checks/bounded-call.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "../lib/checks/gh-api.mjs";
import { sha256 } from "../lib/hash.mjs";
import { parseWorkTreeList, readWorkTreeList } from "../lib/git-read.mjs";
import { logWarn } from "../lib/log.mjs";
import { operatorSizeRefusal } from "../lib/limits.mjs";
import { repoIdentity } from "../lib/worker-pr.mjs";
import { readRepositoryIdentity } from "./eligibility.mjs";
import { gitOrThrow } from "./git.mjs";
import { normalizeItems } from "./items.mjs";

const ROLE_FLAGS = roleFlags(ROLE_KINDS);
const PLACEHOLDERS = new Set(["issue", "title", "branch", "repo", "repoSlug"]);
const MAX_LOOPS = 64;

// The model and effort values that a supported CLI accepts. The adapters pass these through, so a
// value outside the set logs a warning. The agent CLI refuses a bad value at launch.
const MODEL_PATTERNS = {
  claude: /^(?:claude-|opus$|sonnet$|haiku$|fable$)/i,
  codex: /^(?:gpt-|o\d|codex)/i,
  copilot: /^(?:gpt-|claude-|o\d|gemini-|opus$|sonnet$|haiku$|auto$)/i,
  agy: /^gemini-/i,
  opencode: /^[^\s/]+\/\S+$/,
};
const EFFORTS = {
  claude: new Set(["low", "medium", "high", "xhigh", "max"]),
  codex: new Set(["minimal", "low", "medium", "high", "xhigh"]),
  copilot: new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  agy: new Set(["low", "medium", "high", "xhigh", "max"]),
  muse: new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]),
};

export const DEFAULT_TASK_TEMPLATE = [
  "Work on issue {issue} of {repo}.",
  "Read the issue body first, then implement the change in this work tree on branch {branch}.",
  "Commit the change on that branch, push it with `git push -u origin {branch}`, and open one",
  "pull request against the base branch whose body closes the issue with `Closes #{issue}`.",
].join("\n");

export const DEFAULT_PR_TASK_TEMPLATE = [
  "Review pull request {issue} of {repo} in this work tree on branch {branch}.",
  "The work tree holds the pull request head. In work-first or review-first, commit any worker",
  "correction on the same branch and push it with `git push -u origin {branch}`.",
  "In review-only, change nothing and finish after the reviewer turn.",
].join("\n");

/** A usage error, so the CLI exits with code 2. */
export const usage = (message) => Object.assign(new Error(message), { usage: true });

/**
 * Applies the `--timeout` and reviewer sandbox flags shared by both batch parsers to `options`.
 * Returns false for any other flag, so each parser keeps its own cases. Refusals are usage errors.
 * `inline` is the parsed inline form of `flag`.
 */
export function applyBatchFlag(options, flag, read, inline) {
  switch (flag) {
    case "--timeout": {
      const seconds = readNonNegativeInt(flag, read(flag), usage);
      options.timeout = seconds === 0 ? null : seconds;
      return true;
    }
    case "--reviewer-sandbox": {
      const value = read(flag);
      if (!REVIEWER_SANDBOX_FLAG_MODES.includes(value)) {
        throw usage(
          `--reviewer-sandbox must be one of ${REVIEWER_SANDBOX_FLAG_MODES.join(", ")}, got: ${value}`,
        );
      }
      setReviewerSandbox(options, value, false, usage);
      return true;
    }
    case "--reviewer-workspace-write":
      if (inline !== null) throw usage("--reviewer-workspace-write does not take a value.");
      setReviewerSandbox(options, "workspace-write", true, usage);
      return true;
    case "--report-format":
      options.reportFormat = readReportFormat(read(flag), usage);
      return true;
    default:
      return false;
  }
}

function loopCount(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > MAX_LOOPS) {
    throw usage(`--loops must be an integer from 1 to ${MAX_LOOPS}.`);
  }
  return number;
}

/**
 * Splits a task template into text and placeholder tokens in one left-to-right pass, so the text a
 * doubled brace renders is never read again. A doubled brace is literal text; a single-brace
 * `{name}` is a placeholder for a known name and an unknown token otherwise; a brace with no pair
 * stays in the text. Validation and rendering share this tokenizer.
 */
function tokenizeTemplate(template) {
  const tokens = [];
  let text = "";
  const flush = () => {
    if (text !== "") tokens.push({ type: "text", value: text });
    text = "";
  };
  for (let index = 0; index < template.length; index += 1) {
    const char = template[index];
    if ((char === "{" || char === "}") && template[index + 1] === char) {
      text += char;
      index += 1;
      continue;
    }
    if (char === "{") {
      const end = template.indexOf("}", index + 1);
      const name = end === -1 ? null : template.slice(index + 1, end);
      if (name !== null && !name.includes("{")) {
        flush();
        const raw = template.slice(index, end + 1);
        tokens.push(
          PLACEHOLDERS.has(name) ? { type: "placeholder", name } : { type: "unknown", name, raw },
        );
        index = end;
        continue;
      }
    }
    text += char;
  }
  flush();
  return tokens;
}

/** Whether `template` renders `name` as a placeholder after the doubled-brace escape. */
function usesPlaceholder(template, name) {
  return (
    typeof template === "string" &&
    tokenizeTemplate(template).some((token) => token.type === "placeholder" && token.name === name)
  );
}

/** Throws a usage error for an unknown placeholder, or for a template with no {issue} when required. */
function validateTemplate(template, { requireIssue = true } = {}) {
  const tokens = tokenizeTemplate(template);
  for (const token of tokens) {
    if (token.type === "unknown") {
      throw usage(
        `Unknown task placeholder: ${token.raw}. Write {{${token.name}}} for a literal ${token.raw}.`,
      );
    }
  }
  const holdsIssue = tokens.some((token) => token.type === "placeholder" && token.name === "issue");
  if (requireIssue && !holdsIssue) {
    throw usage("The task template must hold {issue}.");
  }
}

/**
 * Refuses a fallback reviewer that cannot receive the refused prompt: orphan markers, an
 * unsupported CLI, an invalid OpenCode pair, or the same CLI and model as the reviewer.
 */
function refuseUnusableFallbackReviewer(options) {
  if (options.fallbackReviewer === null) {
    if (options.fallbackReviewerModel !== null) {
      throw usage("--fallback-reviewer-model requires --fallback-reviewer.");
    }
    if (options.fallbackReviewerEffort !== null) {
      throw usage("--fallback-reviewer-effort requires --fallback-reviewer.");
    }
    return;
  }
  if (!supportedAgents.has(options.fallbackReviewer)) {
    throw usage(`Unsupported fallback-reviewer: ${options.fallbackReviewer}`);
  }
  if (options.isolateRoles.includes("reviewer")) {
    const isolateRefusal = isolateCliRefusal("the fallback reviewer", options.fallbackReviewer);
    if (isolateRefusal) throw usage(isolateRefusal);
  }
  const openCodeRefusal = openCodeOptionsError(
    "fallback-reviewer",
    options.fallbackReviewer,
    options.fallbackReviewerModel,
    options.fallbackReviewerEffort,
  );
  if (openCodeRefusal) throw usage(openCodeRefusal);
  if (
    normalizeAgent(options.fallbackReviewer) === normalizeAgent(options.reviewer) &&
    options.fallbackReviewerModel === options.reviewerModel
  ) {
    throw usage("The fallback reviewer CLI and model must differ from the reviewer.");
  }
  if (
    (options.reviewerSandbox === "read-only" || options.reviewerSandbox === "workspace-write") &&
    normalizeAgent(options.fallbackReviewer) !== "codex"
  ) {
    throw usage(
      `--reviewer-sandbox ${options.reviewerSandbox} is a Codex containment and cannot be used with the ${options.fallbackReviewer} fallback reviewer.`,
    );
  }
}

/**
 * Refuses a fallback worker model that the worker CLI cannot report a refusal for, that equals
 * the primary worker model, or that conflicts with the stored worker effort for OpenCode.
 */
function refuseUnusableFallbackWorker(options) {
  if (options.fallbackWorkerModel === null) return;
  const kind = normalizeAgent(options.worker);
  if (!agentHas(kind, "reportsRefusedModel")) {
    throw usage(
      `--fallback-worker-model is not supported for --worker ${options.worker}: the ${kind} adapter reports no refused model.`,
    );
  }
  const refusal = fallbackWorkerModelError({
    kind,
    workerModel: options.workerModel,
    workerEffort: options.workerEffort,
    fallbackWorkerModel: options.fallbackWorkerModel,
  });
  if (refusal) throw usage(refusal);
}

/**
 * Parses `agent-loop batch start` arguments. Throws an error with `usage: true` for a missing or
 * invalid value. An unknown model or effort logs one warning. Performs no filesystem read except
 * the explicit `--items-file`, and writes nothing.
 * @param {string[]} argv arguments after `batch start`
 */
export function parseBatchArgs(argv) {
  const options = {
    repo: null,
    issues: [],
    skipAdr: [],
    items: null,
    itemsFile: null,
    fromAudit: null,
    base: null,
    workTreeRoot: null,
    taskTemplate: DEFAULT_TASK_TEMPLATE,
    requireSpecification: false,
    trialMerge: false,
    trialMergeAll: false,
    setupCmd: null,
    setupTimeout: DEFAULT_SETUP_TIMEOUT,
    testCmd: null,
    testCmdTimeout: null,
    timeout: DEFAULT_TIMEOUT,
    reviewerSandbox: null,
    reportFormat: "json",
    fallbackReviewer: null,
    fallbackReviewerModel: null,
    fallbackReviewerEffort: null,
    fallbackWorkerModel: null,
    loops: null,
    maxSteps: null,
    workerNoShell: false,
    workerNoBrowser: false,
    isolateRoles: [],
    noCopyLocalFiles: false,
    contextLimitTokens: null,
  };
  for (const role of ROLE_KINDS) {
    options[role] = null;
    options[`${role}Model`] = null;
    options[`${role}Effort`] = null;
  }

  let help = false;
  walkFlags(
    argv,
    0,
    (flag, read, inline) => {
      if (flag === "--help" || flag === "-h") {
        help = true;
        return STOP_FLAG_WALK;
      }
      if (applyBatchFlag(options, flag, read, inline)) return true;
      const readPath = (name) => resolve(read(name));
      if (Object.hasOwn(ROLE_FLAGS, flag)) {
        options[ROLE_FLAGS[flag]] = read(flag);
        return true;
      }
      switch (flag) {
        case "--repo":
          options.repo = readPath(flag);
          break;
        case "--issue": {
          const number = readPositiveInt(flag, read(flag), usage);
          if (options.issues.includes(number)) throw usage(`Duplicate --issue: ${number}.`);
          options.issues.push(number);
          break;
        }
        case "--skip-adr":
          options.skipAdr.push(readPositiveInt(flag, read(flag), usage));
          break;
        case "--items-file":
          options.itemsFile = readPath(flag);
          break;
        case "--require-specification":
          options.requireSpecification = true;
          break;
        case "--trial-merge":
          options.trialMerge = true;
          break;
        case "--trial-merge-all":
          options.trialMergeAll = true;
          break;
        case "--from-audit":
          options.fromAudit = read(flag);
          break;
        case "--loops":
          options.loops = loopCount(read(flag));
          break;
        case "--max-steps":
          options.maxSteps = readPositiveInt(flag, read(flag), usage);
          break;
        case "--base":
          options.base = read(flag);
          break;
        case "--work-tree-root":
          options.workTreeRoot = readPath(flag);
          break;
        case "--task-template":
          options.taskTemplate = read(flag);
          break;
        case "--setup-cmd":
          options.setupCmd = read(flag);
          break;
        case "--setup-timeout":
          options.setupTimeout = readPositiveInt(flag, read(flag), usage);
          break;
        case "--test-cmd":
          options.testCmd = read(flag);
          break;
        case "--test-cmd-timeout":
          options.testCmdTimeout = readPositiveInt(flag, read(flag), usage);
          break;
        case "--fallback-reviewer":
          options.fallbackReviewer = read(flag);
          break;
        case "--fallback-reviewer-model":
          options.fallbackReviewerModel = read(flag);
          break;
        case "--fallback-reviewer-effort":
          options.fallbackReviewerEffort = read(flag);
          break;
        case "--fallback-worker-model":
          options.fallbackWorkerModel = read(flag);
          break;
        case "--worker-no-shell":
          options.workerNoShell = true;
          break;
        case "--worker-no-browser":
          options.workerNoBrowser = true;
          break;
        case "--isolate-roles":
          options.isolateRoles = parseIsolateRoles(read(flag, false, true), { error: usage });
          break;
        case "--no-copy-local-files":
          options.noCopyLocalFiles = true;
          break;
        case CONTEXT_LIMIT_FLAG:
          options.contextLimitTokens = readContextLimit(read(flag), usage);
          break;
        default:
          return false;
      }
      return true;
    },
    { error: usage, allowInlineOnStop: true },
  );
  if (help) return { help: true };

  if (options.repo === null) throw usage("Missing required --repo.");
  if (options.fromAudit !== null && options.issues.length > 0) {
    throw usage("--from-audit cannot be combined with --issue.");
  }
  if (options.fromAudit !== null && options.itemsFile !== null) {
    throw usage("--from-audit cannot be combined with --items-file.");
  }
  if (options.fromAudit === null && options.issues.length > 0 && options.itemsFile !== null) {
    throw usage("--items-file cannot be combined with --issue.");
  }
  if (options.fromAudit === null && options.issues.length === 0 && options.itemsFile === null) {
    throw usage("Missing required --issue, --from-audit, or --items-file.");
  }
  if (options.itemsFile !== null) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(options.itemsFile, "utf8"));
    } catch (err) {
      throw usage(`The items file is unreadable: ${err.message}`);
    }
    try {
      options.items = normalizeItems(raw);
    } catch (err) {
      throw usage(err.message);
    }
    for (const [index, item] of options.items.entries()) {
      if (item.task !== null) {
        const refusal = operatorSizeRefusal(`Item ${index + 1} task`, item.task);
        if (refusal !== null) throw usage(refusal);
        validateTemplate(item.task, { requireIssue: false });
      }
      if (typeof item.text === "string") {
        const refusal = operatorSizeRefusal(`Item ${index + 1} text`, item.text);
        if (refusal !== null) throw usage(refusal);
      }
    }
    options.issues = options.items.map((item) => item.key);
  }
  if (options.loops === null) throw usage("Missing required --loops.");
  if (options.maxSteps === null) throw usage("Missing required --max-steps.");
  for (const role of ROLE_KINDS) {
    if (options[role] === null) throw usage(`Missing required --${role}.`);
  }
  const refusal = initRefusal(options, {
    roles: ROLE_KINDS,
    requiredRoles: ROLE_KINDS,
    isSupportedAgent: (kind) => supportedAgents.has(kind),
    blankTaskText: null,
    rolesFirst: true,
    pathRefusal: () => null,
  });
  if (refusal) throw usage(refusal);
  // The worker CLI must enforce the denial itself, which only a live-probed adapter does
  // (ADR 0243, ADR 0247). The refusal runs before any batch state write or child start.
  if (options.workerNoShell) {
    const noShellRefusal = workerNoShellRefusal(options.worker);
    if (noShellRefusal) throw usage(noShellRefusal);
  }
  // The browser refusal runs before any batch state write or child start too (ADR 0249).
  if (options.workerNoBrowser) {
    const noBrowserRefusal = workerNoBrowserRefusal(options.worker);
    if (noBrowserRefusal) throw usage(noBrowserRefusal);
  }
  if (options.isolateRoles.length > 0) {
    const isolateRefusal = isolateRolesRefusal(options.isolateRoles, {
      orchestrator: options.orchestrator,
      worker: options.worker,
      reviewer: options.reviewer,
    });
    if (isolateRefusal) throw usage(isolateRefusal);
  }
  refuseUnusableFallbackReviewer(options);
  refuseUnusableFallbackWorker(options);
  const logged = new Set();
  for (const role of ROLE_KINDS) {
    logRoleOptionWarnings(
      role,
      options[role],
      options[`${role}Model`],
      options[`${role}Effort`],
      logged,
    );
  }
  if (options.fallbackReviewer !== null) {
    logRoleOptionWarnings(
      "fallback-reviewer",
      options.fallbackReviewer,
      options.fallbackReviewerModel,
      options.fallbackReviewerEffort,
      logged,
    );
  }
  if (options.fallbackWorkerModel !== null) {
    logRoleOptionWarnings(
      "fallback-worker",
      options.worker,
      options.fallbackWorkerModel,
      null,
      logged,
    );
  }
  const needsIssuePlaceholder =
    options.itemsFile === null ||
    (options.items ?? []).some((item) => item.kind === "issue" && item.task === null);
  const templateRefusal = operatorSizeRefusal("--task-template", options.taskTemplate);
  if (templateRefusal !== null) throw usage(templateRefusal);
  validateTemplate(options.taskTemplate, { requireIssue: needsIssuePlaceholder });
  return options;
}

/**
 * The warnings for one configured role's unknown model or effort values, in that order. The agent
 * CLI refuses a bad value at launch.
 */
function roleOptionWarningsFor(role, kind, model, effort) {
  const normalized = kind === null ? null : normalizeAgent(kind);
  if (normalized === null) return [];
  const warnings = [];
  if (model !== null && !(MODEL_PATTERNS[normalized]?.test(model) ?? true)) {
    warnings.push(`Unknown ${role} model: ${model}. The agent CLI refuses a bad value at launch.`);
  }
  const allowed = EFFORTS[normalized];
  if (effort !== null && allowed !== undefined && !allowed.has(effort)) {
    warnings.push(
      `Unknown ${role} effort: ${effort}. The agent CLI refuses a bad value at launch.`,
    );
  }
  return warnings;
}

/** Logs each warning for one configured role once, skipping a text that `logged` holds. */
export function logRoleOptionWarnings(role, kind, model, effort, logged) {
  for (const warning of roleOptionWarningsFor(role, kind, model, effort)) {
    if (logged.has(warning)) continue;
    logged.add(warning);
    logWarn(warning);
  }
}

/**
 * The first value `probe` returns other than `undefined` along `start` and its ancestors, or
 * `undefined` at the filesystem root. Each step visits one ancestor, so a caller that needs every
 * ancestor gets one. A caller that stops at the first existing path returns there.
 */
async function firstAncestorMatch(start, probe) {
  for (let current = start; ;) {
    const found = await probe(current);
    if (found !== undefined) return found;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * The canonical path of `path`, resolving the nearest existing ancestor through the real path and
 * keeping the missing tail. A root reached through a directory link is therefore compared against
 * the real work tree, never against the alias spelling.
 */
async function canonicalWritePath(path) {
  const tail = [];
  const real = await firstAncestorMatch(resolve(path), async (current) => {
    try {
      return await realpath(current);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      tail.push(basename(current));
      return undefined;
    }
  });
  return real === undefined ? resolve(path) : join(real, ...tail.reverse());
}

/** The nearest existing directory at or above `path`. */
async function nearestExistingDirectory(path) {
  const found = await firstAncestorMatch(resolve(path), async (current) => {
    try {
      const entry = await stat(current);
      return entry.isDirectory() ? current : dirname(current);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      return undefined;
    }
  });
  return found ?? parse(resolve(path)).root;
}

/** Refuses a `noun` root inside any Git work tree, not only the target repository (ADR 0106 decision 8). */
export async function refuseRootInGitWorkTree(path, noun, { gitRun = gitOrThrow } = {}) {
  const candidate = await canonicalWritePath(path);
  const top = await gitWorkTreeTop(candidate, gitRun);
  if (top !== null && isInside(top, candidate)) {
    throw usage(`The ${noun} must lie outside every Git work tree.`);
  }
}

// The work-tree top of the nearest existing ancestor of `candidate`, or null. A `.git` entry in
// any ancestor counts even when the Git read fails.
async function gitWorkTreeTop(candidate, gitRun) {
  const ancestor = await nearestExistingDirectory(candidate);
  try {
    const top = (await gitRun(["rev-parse", "--show-toplevel"], ancestor)).trim();
    if (top !== "") return canonicalPath(top);
  } catch {
    // Fall through to the `.git` entry scan.
  }
  const top = await firstAncestorMatch(ancestor, async (current) => {
    try {
      await stat(join(current, ".git"));
      return await canonicalPath(current);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      return undefined;
    }
  });
  return top ?? null;
}

/**
 * The work-tree list of `repo`, read through `readText`, or a usage refusal when the read fails.
 * The refusal of a Git below 2.36.0 names its version, without the `--repo` reason.
 */
export async function workTreeEntries(repo, readText = gitOrThrow) {
  try {
    const stdout = await readWorkTreeList(
      () => readText(["worktree", "list", "--porcelain", "-z"], repo),
      () => readText(["version"], repo),
    );
    return parseWorkTreeList(stdout);
  } catch (err) {
    if (err.timedOut === true) throw usage("The work tree list read of --repo timed out.");
    throw usage(err.isOldGit ? err.message : `--repo is not a Git work tree: ${err.message}`);
  }
}

/**
 * Refuses a work-tree root that is not a writable directory, naming the `noun` that writes it.
 * A missing path is checked at its nearest existing ancestor.
 * `rootError` selects the batch rethrow or the audit usage refusal at a filesystem root.
 */
export async function assertWritableDirectory(path, noun, { rootError = "usage" } = {}) {
  const refusal = `The work-tree root is not a directory the ${noun} can write.`;
  let lastError;
  const writable = await firstAncestorMatch(path, async (current) => {
    try {
      const found = await stat(current);
      if (!found.isDirectory()) throw usage(refusal);
      await access(current, constants.W_OK);
      return true;
    } catch (err) {
      if (err?.usage && rootError !== "throw") throw err;
      if (err?.code !== "ENOENT") throw usage(refusal);
      lastError = err;
      return undefined;
    }
  });
  if (writable === true) return;
  if (rootError === "throw") throw lastError;
  throw usage(refusal);
}

/** The stable short key of a repository path, with a Windows drive letter in lower case. */
export function repoKey(repo) {
  return sha256(repo.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())).slice(0, 12);
}

/**
 * Resolves the main work tree, base branch, base revision, work-tree root, and key shared by a
 * batch and an audit. `readText` returns stdout, and `gitRun` runs the work-tree-root check. Both
 * keep each caller's runner. A `readText` error holds `exitCode`, and `timedOut` after a timeout.
 * With no `options.base`, the base is the branch of `origin/HEAD`, or `main` only when a
 * completed read reports no symbolic `refs/remotes/origin/HEAD`. Any other failure of that read is
 * a usage refusal.
 */
export async function prepareRepository({
  options,
  repo,
  entries,
  readText,
  gitRun,
  noun,
  defaultRoot,
  rootError = "usage",
}) {
  const first = entries[0];
  if (first === undefined || first.bare) throw usage("--repo must name a Git main work tree.");
  const main = await canonicalPath(first.path);
  if (main !== repo) throw usage(`--repo must name the main work tree (${main}).`);

  let base = options.base ?? null;
  if (base === null) {
    try {
      const remote = (
        await readText(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo)
      ).trim();
      base = remote.startsWith("origin/") ? remote.slice("origin/".length) : remote;
    } catch (err) {
      // Exit 1 of the quiet read: the ref is not symbolic (absent or direct). An ended process
      // can report it too.
      if (err.timedOut === true || err.exitCode !== 1) {
        throw usage(`The default base read of refs/remotes/origin/HEAD failed: ${err.message}`);
      }
      base = "main";
    }
  }
  let revision = null;
  try {
    revision = await readText(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`],
      repo,
    );
  } catch (err) {
    if (err.timedOut === true) {
      throw usage(`The base read of refs/remotes/origin/${base} failed: ${err.message}`);
    }
    throw usage(`--base ${base} has no refs/remotes/origin/${base}.`);
  }

  const rootCanonical = await canonicalWritePath(options.workTreeRoot ?? defaultRoot);
  await refuseRootInGitWorkTree(rootCanonical, "work-tree root", { gitRun });
  await assertWritableDirectory(rootCanonical, noun, { rootError });

  return { base, revision, workTreeRoot: rootCanonical, repoKey: repoKey(repo) };
}

/**
 * The GitHub `OWNER/NAME` of the `origin` remote of `repo` when the template or a per-item task
 * names `{repoSlug}`, or null. The origin URL is parsed to a `[HOST/]OWNER/NAME` selector before
 * any `gh` read, so a credential in its userinfo never reaches an argument or an error. The read
 * names that selector explicitly, because `gh` would otherwise choose its own default remote. A
 * failed read is a usage refusal, so no task renders a local path, an empty value, or the literal
 * placeholder.
 */
async function resolveRepoSlug(options, repo, gh, gitRun, ghTimeoutMs) {
  const texts = [options.taskTemplate, ...(options.items ?? []).map((item) => item.task)];
  if (!texts.some((text) => usesPlaceholder(text, "repoSlug"))) return null;
  if (typeof gh !== "function") {
    throw usage("The GitHub repository name read is unavailable for {repoSlug}.");
  }
  let remote;
  try {
    remote = (await gitRun(["remote", "get-url", "origin"], repo)).trim();
  } catch {
    throw usage("The origin remote URL read failed for {repoSlug}.");
  }
  if (remote === "") {
    throw usage("The origin remote URL is empty, so {repoSlug} cannot be resolved.");
  }
  let selector;
  try {
    selector = await repoIdentity(remote, { cwd: repo, timeoutMs: ghTimeoutMs });
  } catch {
    selector = null;
  }
  if (selector === null) {
    throw usage(
      "The origin remote URL is not a readable repository URL, so {repoSlug} cannot be resolved.",
    );
  }
  const bounded = boundedRunner(gh, ghTimeoutMs);
  try {
    const identity = await readRepositoryIdentity({ gh: bounded, repo, selector });
    return identity.nameWithOwner;
  } catch (err) {
    throw usage(`The GitHub repository name read failed: ${err?.message ?? err}`);
  }
}

/**
 * Resolves the repository, base branch, and work-tree root of a batch, refusing before any state
 * write or child process exists. `id` names the default work-tree root. `gh` performs the
 * repository name read that `{repoSlug}` needs.
 * @param {object} options parsed options
 * @param {{
 *   gitRun?: (args: string[], cwd: string) => Promise<string>,
 *   gh?: (args: string[], cwd: string, options?: object) => Promise<object>,
 *   ghTimeoutMs?: number,
 * }} [deps]
 */
export async function prepareBatch(
  options,
  { gitRun = gitOrThrow, gh = null, ghTimeoutMs = DEFAULT_READ_TIMEOUT_MS } = {},
) {
  const repo = await canonicalPath(options.repo);
  const entries = await workTreeEntries(repo);
  const prepared = await prepareRepository({
    options,
    repo,
    entries,
    readText: gitRun,
    gitRun,
    noun: "batch",
    rootError: "throw",
    defaultRoot: join(dirname(repo), `${basename(repo)}-batch-${options.id ?? "preview"}`),
  });
  const repoSlug = await resolveRepoSlug(options, repo, gh, gitRun, ghTimeoutMs);
  return {
    ...options,
    repo,
    repoSlug,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    repoKey: prepared.repoKey,
    roles: Object.fromEntries(
      ROLE_KINDS.map((role) => [
        role,
        {
          kind: options[role],
          model: options[`${role}Model`],
          effort: options[`${role}Effort`],
        },
      ]),
    ),
    fallbackReviewer:
      options.fallbackReviewer === null || options.fallbackReviewer === undefined
        ? null
        : {
            kind: options.fallbackReviewer,
            model: options.fallbackReviewerModel,
            effort: options.fallbackReviewerEffort,
          },
    fallbackWorkerModel: options.fallbackWorkerModel ?? null,
  };
}

/**
 * Renders a template in one pass, so a substituted value that holds braces is not read again as an
 * escape or a placeholder. An unknown placeholder stays literal; validation refuses it first. A
 * `{repoSlug}` with no value throws, because a task must never receive a missing repository name.
 */
export function renderTask(template, { issue, title, branch, repo, repoSlug = null }) {
  const values = { issue: String(issue), title, branch, repo, repoSlug };
  return tokenizeTemplate(template)
    .map((token) => {
      if (token.type === "text") return token.value;
      if (token.type === "placeholder") {
        if (token.name === "repoSlug" && values.repoSlug == null) {
          throw new Error("No value for task placeholder {repoSlug}.");
        }
        return values[token.name];
      }
      return token.raw;
    })
    .join("");
}
