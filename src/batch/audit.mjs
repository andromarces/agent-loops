// Reviewer audits and consolidated issue creation (ADR 0109). One foreground command runs two or
// more read-only reviewer turns on one frozen revision, one consolidation turn after every requested
// audit succeeds, and one runtime-owned issue write per consolidated finding. No child creates,
// edits, comments on, or labels an issue.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defaultAgents } from "../agents/index.mjs";
import { invoke } from "../child-turn.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "../lib/checks/gh-api.mjs";
import { boundedRunner } from "../lib/checks/bounded-call.mjs";
import { logError, logInfo, logWarn } from "../lib/log.mjs";
import { formatProcessEnd, readProcessEnds } from "../lib/process-end-log.mjs";
import { redactEnvSecrets } from "../lib/redact.mjs";
import { recordSystemState } from "../lib/system-state-record.mjs";
import { isFatalTurnError, mutationPathsForRecord, withMutationCheck } from "../lib/snapshot.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";
import { auditReviewerPrompt } from "../prompts/reviewer.mjs";
import { usage } from "./args.mjs";
import {
  auditPaths,
  auditSummary,
  checkoutIsFrozen,
  checkoutStopReason,
  createAuditWorkTree,
  readAudit,
  readAuditCheckout,
  readAuditCheckoutAfterReview,
  writeAudit,
} from "./audit-store.mjs";
import {
  auditPrompt,
  consolidationLinkedMatchCalls,
  consolidationMatchCalls,
  consolidationMergeCalls,
  parseFindings,
  parseMatches,
  parseMergedFindings,
  selectAuditMessage,
  validateMatches,
  validateMergedFindings,
} from "./audit-prompts.mjs";
import { readGhJson } from "./gh-read.mjs";
import { identityEqual, pathIdentity, workTreeFailureText } from "./git.mjs";
import { progress } from "./loop-records.mjs";
import { runSetup, setupFailureLine } from "./worker.mjs";

const ISSUE_PAGE_LIMIT = 1000;

/**
 * A pause that names its reason code, so the checkpoint keeps a short value and a detail. `leftover`
 * names what a failed step can leave, and an interrupted stop keeps it.
 */
class Pause extends Error {
  constructor(reason, message, leftover) {
    super(message);
    this.pauseReason = reason;
    this.leftover = leftover;
  }
}

/** A stop that leaves the audit work tree as found for the owner (ADR 0019, ADR 0109). */
class NeedsOwner extends Error {
  constructor(reason, message, errorPaths = null) {
    super(message);
    this.pauseReason = reason;
    this.needsOwner = true;
    this.errorPaths = errorPaths;
  }
}

/** The error field and errorPaths field for an error; error is null and errorPaths is undefined for none. */
function errorFields(err = null) {
  const paths =
    err === null
      ? null
      : Array.isArray(err.errorPaths)
        ? err.errorPaths
        : mutationPathsForRecord(err);
  return {
    error: err === null ? null : errorText(err),
    errorPaths: paths ?? undefined,
  };
}

function initialState(prepared) {
  return {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: prepared.base,
    revision: prepared.revision,
    focus: prepared.focus ?? null,
    workTreeRoot: prepared.workTreeRoot,
    workTree: null,
    settings: {
      reviewers: prepared.reviewers,
      worker: prepared.worker,
      timeout: prepared.timeout,
      reviewerSandbox: prepared.reviewerSandbox,
      setupCmd: prepared.setupCmd,
      setupTimeout: prepared.setupTimeout,
    },
    status: "running",
    pauseReason: null,
    reason: null,
    approvedPartial: false,
    approvedRevision: null,
    approvedFailed: [],
    approvedAt: null,
    reviewers: prepared.reviewers.map((reviewer, index) => ({
      index,
      kind: reviewer.kind,
      model: reviewer.model,
      effort: reviewer.effort,
      status: "pending",
      ...errorFields(),
      findings: [],
      auditedRevision: null,
      clean: null,
    })),
    existingIssues: null,
    consolidation: { status: "pending", ...errorFields(), findings: [] },
    pendingCreate: null,
    created: [],
    issues: null,
  };
}

/** Removes stored source ids from one audit issue or creation entry. */
function withoutSources(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const copy = { ...entry };
  delete copy.sources;
  return copy;
}

/** Drops every saved audit result and the owner approval when the audit evidence changed. */
function discardSavedFindings(state) {
  return {
    ...state,
    errorPaths: errorFields().errorPaths,
    approvedPartial: false,
    approvedRevision: null,
    approvedFailed: [],
    approvedAt: null,
    reviewers: state.reviewers.map((reviewer) =>
      reviewer.status === "succeeded" || reviewer.status === "running"
        ? {
            ...reviewer,
            status: "pending",
            ...errorFields(),
            findings: [],
            auditedRevision: null,
            clean: null,
          }
        : reviewer,
    ),
    issues: Array.isArray(state.issues) ? state.issues.map(withoutSources) : state.issues,
    created: Array.isArray(state.created) ? state.created.map(withoutSources) : state.created,
    pendingCreate:
      state.pendingCreate === null || state.pendingCreate === undefined
        ? state.pendingCreate
        : withoutSources(state.pendingCreate),
    consolidation: { status: "pending", ...errorFields(), findings: [] },
  };
}

function sameIndexes(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const sortedLeft = [...left].sort((a, b) => a - b);
  const sortedRight = [...right].sort((a, b) => a - b);
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function failedIndexes(state) {
  return state.reviewers
    .filter((reviewer) => reviewer.status === "failed")
    .map((reviewer) => reviewer.index);
}

/** True when the owner approved this exact failed set on this exact audited revision. */
function approvalMatches(state) {
  return (
    state.approvedPartial === true &&
    state.approvedRevision === state.revision &&
    sameIndexes(state.approvedFailed, failedIndexes(state))
  );
}

/** Clears an approval whose failed set or revision changed since the owner gave it. */
function clearStaleApproval(state) {
  if (state.approvedPartial === true && !approvalMatches(state)) {
    return {
      ...state,
      approvedPartial: false,
      approvedRevision: null,
      approvedFailed: [],
      approvedAt: null,
    };
  }
  return state;
}

function savedFindingsAreBound(state) {
  return state.reviewers.every(
    (reviewer) =>
      reviewer.status !== "succeeded" ||
      (reviewer.auditedRevision === state.revision && reviewer.clean === true),
  );
}

function reviewerSandboxMode(kind, reviewerSandbox) {
  if (kind !== "codex") return null;
  return reviewerSandbox ?? "none";
}

// Bounds of the capture: the newest recorded ends that are logged, and the window in ms on each
// side of the failed Git run that an entry must fall in.
const PROCESS_END_ENTRIES_LOGGED = 4;
const PROCESS_END_WINDOW_MS = 5000;

/**
 * The stop text of a failed checkout read, logged one line per recorded process-tree end inside
 * the read's window, so the 300-character cut of a log line never drops a pid. A pid match is a
 * correlation, not proof: a taskkill can exit 128 and kill nothing, and a missing entry can come
 * from the record's tail bound. The reason names only exit codes, byte counts, durations, and pids.
 * `startRecord` then starts the system state record and does not wait for it (ADR 0341).
 */
function checkoutReadFailure(auditId, checkout, startRecord) {
  const reason = checkoutStopReason(checkout);
  logWarn(`audit ${auditId}: ${reason}`);
  // The window starts at the read's first Git command, not at an estimate from the end and the
  // longer of two sequential commands, and it ends after this read with the same margin.
  const startedAt = Number.isInteger(checkout.startedAt) ? checkout.startedAt : Date.now();
  const entries = readProcessEnds({
    since: startedAt - PROCESS_END_WINDOW_MS,
    until: Date.now() + PROCESS_END_WINDOW_MS,
    limit: PROCESS_END_ENTRIES_LOGGED,
  });
  if (entries.length === 0) {
    logWarn(`audit ${auditId}: no process-tree end recorded in the read window`);
  }
  for (const entry of entries) {
    logWarn(`audit ${auditId}: process-tree end ${formatProcessEnd(entry)}`);
  }
  startRecord({ label: `audit ${auditId}`, startedAt });
  return reason;
}

async function defaultRunTurn({
  kind,
  model,
  effort,
  roleName,
  prompt,
  cwd,
  timeout,
  signal,
  sandboxMode = null,
  messageParser = parseFindings,
}) {
  const state = { kind, model, effort, sessionId: null };
  const response = await withMutationCheck(
    cwd,
    roleName,
    () =>
      invoke({
        agents: defaultAgents,
        state,
        roleName,
        prompt,
        opts: {
          cwd,
          readOnly: true,
          separateMessages: true,
          ...(sandboxMode === null || sandboxMode === undefined ? {} : { sandbox: sandboxMode }),
          timeout,
          signal,
        },
        onEvent: () => {},
        stepsUsed: 0,
      }),
    { signal },
  );
  return selectAuditMessage(state.assistantMessages ?? [response], messageParser);
}

async function readIssueList({ gh, repo, withBody = false }) {
  let parsed;
  try {
    parsed = await readGhJson(
      gh,
      [
        "issue",
        "list",
        "--state",
        "all",
        "--limit",
        String(ISSUE_PAGE_LIMIT),
        "--json",
        withBody ? "number,title,state,url,body" : "number,title,state,url",
      ],
      repo,
    );
  } catch (err) {
    if (err?.kind === "json") {
      throw new Pause("issue-read-failed", "the issue read returned an unreadable value");
    }
    if (err?.kind === "empty" || err?.kind === "timeout" || err?.kind === "status") {
      throw new Pause("issue-read-failed", "the issue read failed");
    }
    throw new Pause("issue-read-failed", `the issue read failed: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Pause("issue-read-failed", "the issue read returned an unreadable value");
  }
  if (parsed.length >= ISSUE_PAGE_LIMIT) {
    throw new Pause(
      "issue-read-incomplete",
      `the issue list returned ${ISSUE_PAGE_LIMIT} entries, which is the page limit`,
    );
  }
  const issues = [];
  for (const entry of parsed) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      !Number.isSafeInteger(entry.number) ||
      typeof entry.title !== "string" ||
      typeof entry.state !== "string"
    ) {
      throw new Pause("issue-read-failed", "the issue read returned an unreadable value");
    }
    issues.push({
      number: entry.number,
      title: entry.title,
      state: entry.state,
      url: typeof entry.url === "string" ? entry.url : null,
      ...(withBody ? { body: typeof entry.body === "string" ? entry.body : "" } : {}),
    });
  }
  return issues;
}

function pendingMarker(identity) {
  return `Audit-Finding: ${identity}`;
}

/**
 * Reconciles one pending create by its stable marker in the issue body. A write that landed is
 * adopted whatever title a re-audit gives the finding; a write that did not land clears the record.
 */
async function reconcilePendingCreate({ state, gh }) {
  const pending = state.pendingCreate;
  if (pending === null) return state;
  const issues = await readIssueList({ gh, repo: state.repo, withBody: true });
  const marker = pendingMarker(pending.identity);
  const found = issues.find((issue) => issue.body.includes(marker));
  if (found === undefined) {
    return { ...state, pendingCreate: null };
  }
  const entry = {
    identity: pending.identity,
    title: found.title,
    number: found.number,
    url: found.url,
    createdAt: new Date().toISOString(),
    ...(Array.isArray(pending.sources) ? { sources: pending.sources } : {}),
  };
  const created = [...(state.created ?? [])];
  if (!created.some((item) => item.identity === pending.identity)) created.push(entry);
  const frozen = Array.isArray(state.issues) ? [...state.issues] : [];
  upsertIssue(frozen, { ...entry, existing: false });
  const existingIssues = Array.isArray(state.existingIssues)
    ? [...state.existingIssues]
    : state.existingIssues;
  if (
    Array.isArray(existingIssues) &&
    !existingIssues.some((issue) => issue.number === found.number)
  ) {
    existingIssues.push({
      number: found.number,
      title: found.title,
      state: found.state,
      url: found.url,
    });
  }
  return {
    ...state,
    pendingCreate: null,
    created,
    issues: frozen,
    existingIssues,
  };
}

function issueNumberFromUrl(stdout) {
  const match = /\/issues\/(\d+)\s*$/.exec(String(stdout ?? "").trim());
  return match ? Number(match[1]) : null;
}

function createdBody({ finding, auditId, revision, identity }) {
  const evidence = finding.evidence === "" ? "" : `\n\nEvidence: ${finding.evidence}`;
  return `${finding.body}${evidence}\n\nAudit-Run: ${auditId}\nAudit-Finding: ${identity}\nAudit-Revision: ${revision}`;
}

function sameTitle(left, right) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sameSources(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const sortedLeft = [...left].sort((a, b) => a - b);
  const sortedRight = [...right].sort((a, b) => a - b);
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function sameFindingEntry(entry, finding) {
  if (Array.isArray(entry.sources)) {
    return Array.isArray(finding.sources) && sameSources(entry.sources, finding.sources);
  }
  return sameTitle(entry.title, finding.title);
}

/** Adds an issue to the frozen set, or updates the entry for the same number or identity. */
function upsertIssue(issues, entry) {
  const index = issues.findIndex(
    (issue) =>
      issue.number === entry.number ||
      (entry.identity !== undefined && issue.identity === entry.identity),
  );
  if (index === -1) issues.push(entry);
  else issues[index] = { ...issues[index], ...entry };
}

async function writeState(runsRoot, state) {
  await writeAudit(runsRoot, state);
  return state;
}

/**
 * Starts, resumes, or approves one audit run. Returns `{ exitCode, summary }`. Every store write is
 * a change; a status read and a run with nothing to do write nothing.
 * @param {{ prepared: object, runsRoot: string, gh: Function, signal?: AbortSignal, deps?: object }} options
 */
export async function runAudit({ prepared, runsRoot, gh, signal = null, deps = {} }) {
  const paths = auditPaths(runsRoot);
  const mode = prepared.mode ?? "start";
  const callGh = boundedRunner(gh, deps.ghTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS, signal);
  const release = await tryStateLock(paths.lock(prepared.id), { label: "Audit", noun: "audit" });
  if (release === null) {
    const state = await readAudit(runsRoot, prepared.id);
    if (state === null) throw usage(`No audit ${prepared.id}.`);
    const paused = {
      ...state,
      status: "paused",
      pauseReason: "audit-locked",
      reason: "another command owns the audit",
      errorPaths: errorFields().errorPaths,
    };
    return { exitCode: 1, summary: auditSummary(paused) };
  }

  // The system state record of a failed checkout read. It never settles the outcome: its faults are
  // swallowed, and it is awaited after the stop is saved and the lock release is attempted. A failed
  // release still waits for it, then gives its own error.
  const record = deps.recordSystemState ?? recordSystemState;
  let systemState;
  const startRecord = (options) => {
    systemState = (async () => record({ ...options, signal }))().catch(() => {});
  };

  try {
    let state = await readAudit(runsRoot, prepared.id);
    if (state !== null && state.status === "created") {
      return { exitCode: 0, summary: auditSummary(state) };
    }
    if (mode === "start") {
      if (state !== null) throw usage(`Audit ${prepared.id} already exists.`);
      state = initialState(prepared);
      await writeState(runsRoot, state);
      progress(
        `audit ${state.id} started (${state.reviewers.length} reviewer(s), revision ${state.revision.slice(0, 12)})`,
      );
    } else if (state === null) {
      throw usage(`No audit ${prepared.id}.`);
    }

    if (mode === "approve") {
      const failed = failedIndexes(state);
      if (failed.length > 0 && !approvalMatches(state)) {
        state = {
          ...state,
          approvedPartial: true,
          approvedRevision: state.revision,
          approvedFailed: failed.sort((left, right) => left - right),
          approvedAt: new Date().toISOString(),
        };
        await writeState(runsRoot, state);
      }
    }

    if (state.workTree === null) {
      let workTree;
      try {
        workTree = await (deps.createWorkTree ?? createAuditWorkTree)({
          repo: prepared.repo,
          revision: state.revision,
          workTree: join(prepared.workTreeRoot, "revision"),
        });
      } catch (err) {
        throw new Pause(
          "work-tree-failed",
          `the audit work tree was not created: ${workTreeFailureText(err)}`,
          err.leftover,
        );
      }
      state = { ...state, workTree };
      await writeState(runsRoot, state);
      progress(`audit ${state.id}: revision ${state.revision.slice(0, 12)} checked out`);
    } else {
      const identity = await pathIdentity(state.workTree.path);
      if (identity === null) {
        throw new NeedsOwner("work-tree-missing", "the recorded audit work tree is missing");
      }
      if (!identityEqual(identity, state.workTree)) {
        throw new NeedsOwner("work-tree-changed", "the recorded audit work tree identity changed");
      }
    }

    const runTurn = deps.runTurn ?? defaultRunTurn;
    const readCheckout = deps.readCheckout ?? readAuditCheckout;
    const readCheckoutAfterReview = deps.readCheckoutAfterReview ?? readAuditCheckoutAfterReview;

    const ensureFrozenCheckout = async () => {
      const checkout = await readCheckout(state.workTree.path, state.revision);
      if (checkout.kind === "failed") {
        throw new Pause(
          "checkout-read-failed",
          checkoutReadFailure(state.id, checkout, startRecord),
        );
      }
      if (!checkoutIsFrozen(checkout)) {
        const reason = checkoutStopReason(checkout);
        state = {
          ...discardSavedFindings(state),
          status: "needs-owner",
          pauseReason: "work-tree-changed",
          reason,
        };
        await writeState(runsRoot, state);
        throw new NeedsOwner("work-tree-changed", reason);
      }
      if (!savedFindingsAreBound(state)) {
        state = discardSavedFindings(state);
        await writeState(runsRoot, state);
        progress(`audit ${state.id}: discarded saved findings because the checkout changed`);
      }
      return checkout;
    };

    await ensureFrozenCheckout();

    if (state.setupDone !== true && state.settings.setupCmd) {
      const setup = await runSetup({
        command: state.settings.setupCmd,
        workTree: state.workTree.path,
        timeoutSeconds: state.settings.setupTimeout,
        signal,
        deps,
      });
      if (signal?.aborted) throw Object.assign(new Error("interrupted"), { isCanceled: true });
      if (!setup.ok) {
        throw new Pause("setup-failed", `the setup command failed (${setupFailureLine(setup)})`);
      }
      state = { ...state, setupDone: true };
      await writeState(runsRoot, state);
      await ensureFrozenCheckout();
    }

    for (const reviewer of state.reviewers) {
      if (reviewer.status === "succeeded") continue;
      if (approvalMatches(state) && reviewer.status === "failed") continue;
      if (signal?.aborted) throw Object.assign(new Error("interrupted"), { isCanceled: true });
      const cleared = errorFields();
      state = {
        ...withReviewer(state, reviewer.index, { status: "running", ...cleared }),
        status: "running",
        pauseReason: null,
        reason: null,
        errorPaths: cleared.errorPaths,
      };
      await writeState(runsRoot, state);
      const sandboxMode = reviewerSandboxMode(reviewer.kind, state.settings.reviewerSandbox);
      try {
        const response = await runTurn({
          kind: reviewer.kind,
          model: reviewer.model,
          effort: reviewer.effort,
          roleName: "reviewer",
          messageParser: parseFindings,
          prompt: auditReviewerPrompt({
            prompt: auditPrompt({
              revision: state.revision,
              base: state.base,
              kind: reviewer.kind,
              focus: state.focus ?? null,
            }),
            sandboxMode,
            reviewerKind: reviewer.kind,
          }),
          cwd: state.workTree.path,
          timeout: state.settings.timeout,
          signal,
          sandboxMode,
        });
        const findings = parseFindings(response);
        if (findings === null) {
          throw new Error("the reviewer returned no valid findings document");
        }
        const after = await readCheckoutAfterReview(state.workTree.path, state.revision);
        if (after.kind === "failed") {
          throw new Pause(
            "checkout-read-failed",
            checkoutReadFailure(state.id, after, startRecord),
          );
        }
        if (!checkoutIsFrozen(after)) {
          throw new NeedsOwner("work-tree-changed", checkoutStopReason(after));
        }
        state = withReviewer(state, reviewer.index, {
          status: "succeeded",
          ...errorFields(),
          findings,
          auditedRevision: state.revision,
          clean: true,
        });
        progress(
          `audit ${state.id}: reviewer ${reviewer.kind} succeeded (${findings.length} finding(s))`,
        );
      } catch (err) {
        if (err?.isCanceled || signal?.aborted) throw err;
        const fields = errorFields(err);
        state = withReviewer(state, reviewer.index, {
          status: "failed",
          ...fields,
          auditedRevision: null,
          clean: null,
        });
        await writeState(runsRoot, state);
        if (err?.needsOwner) throw err;
        if (err?.name === "MutationError") {
          throw new NeedsOwner("work-tree-changed", fields.error, fields.errorPaths ?? null);
        }
        if (isFatalTurnError(err)) {
          throw new Pause("snapshot-failed", errorText(err));
        }
        if (err?.pauseReason) throw err;
        progress(`audit ${state.id}: reviewer ${reviewer.kind} failed`);
      }
      await writeState(runsRoot, state);
    }

    await ensureFrozenCheckout();
    state = clearStaleApproval(state);
    await writeState(runsRoot, state);

    const unsuccessful = state.reviewers.filter((reviewer) => reviewer.status !== "succeeded");
    const approvedFailures =
      approvalMatches(state) && unsuccessful.every((reviewer) => reviewer.status === "failed");
    if (unsuccessful.length > 0 && !approvedFailures) {
      const names = unsuccessful.map((reviewer) => reviewer.kind).join(", ");
      state = {
        ...state,
        status: "paused",
        pauseReason: "audit-failed",
        reason: `the audit did not succeed for: ${names}`,
        errorPaths: errorFields().errorPaths,
      };
      await writeState(runsRoot, state);
      progress(`audit ${state.id}: paused (${state.pauseReason})`);
      return { exitCode: 1, summary: auditSummary(state) };
    }

    if (state.existingIssues === null) {
      const issues = await readIssueList({ gh: callGh, repo: prepared.repo });
      state = { ...state, existingIssues: issues };
      await writeState(runsRoot, state);
    }

    if (state.pendingCreate !== null) {
      state = await reconcilePendingCreate({ state, gh: callGh });
      await writeState(runsRoot, state);
    }

    if (state.consolidation.status !== "succeeded") {
      const cleared = errorFields();
      const running = {
        ...state,
        status: "running",
        pauseReason: null,
        reason: null,
        errorPaths: cleared.errorPaths,
        consolidation: { ...state.consolidation, status: "running", ...cleared },
      };
      const runningChanged =
        state.status !== running.status ||
        state.pauseReason !== running.pauseReason ||
        state.reason !== running.reason ||
        state.consolidation.status !== running.consolidation.status ||
        state.consolidation.error !== running.consolidation.error;
      if (runningChanged) {
        state = running;
        await writeState(runsRoot, state);
      }
      const successes = state.reviewers.filter((reviewer) => reviewer.status === "succeeded");
      try {
        const sourceFindings = successes.flatMap((reviewer) =>
          reviewer.findings.map((finding) => ({ reviewer: reviewer.kind, finding })),
        );
        const items = sourceFindings.map(({ reviewer, finding }, id) => ({
          id,
          reviewer,
          title: finding.title,
          body: finding.body,
          evidence: finding.evidence,
        }));
        const originalById = new Map(items.map((item) => [item.id, item]));
        const matches = new Map();
        const clippedIds = new Set();
        const matchCalls = consolidationMatchCalls({
          auditId: state.id,
          revision: state.revision,
          findings: items,
          issues: state.existingIssues,
          focus: state.focus ?? null,
        });
        for (const call of matchCalls) {
          for (const id of call.clippedIds) clippedIds.add(id);
          const response = await runTurn({
            kind: state.settings.worker.kind,
            model: state.settings.worker.model,
            effort: state.settings.worker.effort,
            roleName: "worker",
            prompt: call.prompt,
            cwd: state.workTree.path,
            timeout: state.settings.timeout,
            signal,
            messageParser: parseMatches,
          });
          const parsed = parseMatches(response);
          const validated = validateMatches(
            parsed,
            call.findings.map((finding) => finding.id),
            call.issues.map((issue) => issue.number),
          );
          if (validated === null) {
            throw new Pause(
              "consolidation-invalid",
              "the consolidation returned an invalid match set",
            );
          }
          for (const match of validated) {
            const current = matches.get(match.id);
            if (current === undefined || match.existingIssue < current) {
              matches.set(match.id, match.existingIssue);
            }
          }
        }
        const phaseOneUnmatched = items.filter((item) => !matches.has(item.id));
        const linkedIssues = [];
        const linkedByNumber = new Map();
        for (const item of items) {
          if (!matches.has(item.id)) continue;
          const number = matches.get(item.id);
          let linked = linkedByNumber.get(number);
          if (linked === undefined) {
            const issue = state.existingIssues.find((entry) => entry.number === number);
            linked = { number, title: issue.title, state: issue.state, findings: [] };
            linkedByNumber.set(number, linked);
            linkedIssues.push(linked);
          }
          linked.findings.push(item.title);
        }
        const linkedMatchCalls = consolidationLinkedMatchCalls({
          auditId: state.id,
          revision: state.revision,
          findings: phaseOneUnmatched,
          linkedIssues,
          focus: state.focus ?? null,
        });
        const linkedMatches = new Map();
        for (const call of linkedMatchCalls) {
          for (const id of call.clippedIds) clippedIds.add(id);
          const response = await runTurn({
            kind: state.settings.worker.kind,
            model: state.settings.worker.model,
            effort: state.settings.worker.effort,
            roleName: "worker",
            prompt: call.prompt,
            cwd: state.workTree.path,
            timeout: state.settings.timeout,
            signal,
            messageParser: parseMatches,
          });
          const parsed = parseMatches(response);
          const validated = validateMatches(
            parsed,
            call.findings.map((finding) => finding.id),
            call.issues.map((issue) => issue.number),
          );
          if (validated === null) {
            throw new Pause(
              "consolidation-invalid",
              "the consolidation returned an invalid match set",
            );
          }
          for (const match of validated) {
            const current = linkedMatches.get(match.id);
            if (current === undefined || match.existingIssue < current) {
              linkedMatches.set(match.id, match.existingIssue);
            }
          }
        }
        const stillUnmatched = phaseOneUnmatched.filter((item) => !linkedMatches.has(item.id));
        const mergeCalls = consolidationMergeCalls({
          auditId: state.id,
          revision: state.revision,
          findings: stillUnmatched,
          focus: state.focus ?? null,
        });
        const mergedFindings = [];
        const mergedSourceIds = new Set();
        for (const call of mergeCalls) {
          for (const id of call.clippedIds) clippedIds.add(id);
          const response = await runTurn({
            kind: state.settings.worker.kind,
            model: state.settings.worker.model,
            effort: state.settings.worker.effort,
            roleName: "worker",
            prompt: call.prompt,
            cwd: state.workTree.path,
            timeout: state.settings.timeout,
            signal,
            messageParser: parseMergedFindings,
          });
          const parsed = parseMergedFindings(response);
          const validated = validateMergedFindings(
            parsed,
            call.findings.map((finding) => finding.id),
            state.existingIssues.map((issue) => issue.number),
          );
          if (validated === null) {
            throw new Pause(
              "consolidation-invalid",
              "the consolidation returned an invalid merged set",
            );
          }
          for (const finding of validated) {
            for (const id of finding.sources) {
              if (mergedSourceIds.has(id)) {
                throw new Pause(
                  "consolidation-invalid",
                  "the consolidation returned an invalid merged set",
                );
              }
              mergedSourceIds.add(id);
            }
            mergedFindings.push(finding);
          }
        }
        if (stillUnmatched.some((item) => !mergedSourceIds.has(item.id))) {
          throw new Pause(
            "consolidation-invalid",
            "the consolidation returned an invalid merged set",
          );
        }
        const mergedBySource = new Map();
        for (const finding of mergedFindings) {
          for (const id of finding.sources) mergedBySource.set(id, finding);
        }
        const emittedMerged = new Set();
        const consolidated = [];
        for (const item of items) {
          if (matches.has(item.id)) {
            consolidated.push({
              sources: [item.id],
              title: item.title,
              body: item.body,
              evidence: item.evidence,
              existingIssue: matches.get(item.id),
            });
            continue;
          }
          if (linkedMatches.has(item.id)) {
            consolidated.push({
              sources: [item.id],
              title: item.title,
              body: item.body,
              evidence: item.evidence,
              existingIssue: linkedMatches.get(item.id),
            });
            continue;
          }
          const mergedFinding = mergedBySource.get(item.id);
          if (mergedFinding === undefined || emittedMerged.has(mergedFinding)) continue;
          emittedMerged.add(mergedFinding);
          let body = mergedFinding.body;
          let evidence = mergedFinding.evidence;
          const clippedSources = mergedFinding.sources
            .filter((id) => clippedIds.has(id))
            .sort((left, right) => left - right);
          if (mergedFinding.sources.length === 1 && clippedSources.length === 1) {
            const original = originalById.get(clippedSources[0]);
            body = original.body;
            evidence = original.evidence;
          } else if (clippedSources.length > 0) {
            const appended = clippedSources
              .map((id) => {
                const original = originalById.get(id);
                const originalEvidence =
                  original.evidence === "" ? "" : `\n\nEvidence: ${original.evidence}`;
                return `${original.body}${originalEvidence}`;
              })
              .join("\n\n");
            body = `${body}\n\n${appended}`;
          }
          consolidated.push({
            sources: [...mergedFinding.sources],
            title: mergedFinding.title,
            body,
            evidence,
            existingIssue: mergedFinding.existingIssue,
          });
        }
        const cleared = errorFields();
        state = {
          ...state,
          errorPaths: cleared.errorPaths,
          consolidation: { status: "succeeded", ...cleared, findings: consolidated },
        };
      } catch (err) {
        if (err?.isCanceled || signal?.aborted) throw err;
        const reason = err?.pauseReason ?? "consolidation-failed";
        const fields = errorFields(err);
        state = {
          ...state,
          status: "paused",
          pauseReason: reason,
          reason: errorText(err),
          errorPaths: fields.errorPaths,
          consolidation: {
            ...state.consolidation,
            status: "failed",
            ...fields,
          },
        };
        await writeState(runsRoot, state);
        return { exitCode: 1, summary: auditSummary(state) };
      }
      await writeState(runsRoot, state);
    }

    state = await createIssues({ state, runsRoot, gh: callGh, signal });
    progress(
      `audit ${state.id}: created ${state.issues.length} issue(s), ${state.issues.filter((issue) => issue.existing).length} linked`,
    );
    return { exitCode: state.status === "created" ? 0 : 1, summary: auditSummary(state) };
  } catch (err) {
    const state = await readAudit(runsRoot, prepared.id);
    if (state === null) throw err;
    if (err?.isCanceled || signal?.aborted) {
      const interrupted = {
        ...(err?.needsOwner ? discardSavedFindings(state) : state),
        status: "interrupted",
        pauseReason: "interrupted",
        reason: err?.leftover
          ? redactEnvSecrets(`interrupted by SIGINT: ${err.leftover}`)
          : "interrupted by SIGINT",
        errorPaths: errorFields().errorPaths,
      };
      await writeState(runsRoot, interrupted);
      return { exitCode: 130, summary: auditSummary(interrupted) };
    }
    if (err?.usage) throw err;
    const fields = errorFields(err);
    if (err?.needsOwner) {
      const owner = {
        ...discardSavedFindings(state),
        status: "needs-owner",
        pauseReason: err.pauseReason ?? "work-tree-changed",
        reason: errorText(err),
        errorPaths: fields.errorPaths,
      };
      await writeState(runsRoot, owner);
      return { exitCode: 1, summary: auditSummary(owner) };
    }
    const paused = {
      ...state,
      status: "paused",
      pauseReason: err?.pauseReason ?? "audit-failed",
      reason: errorText(err),
      errorPaths: fields.errorPaths,
    };
    await writeState(runsRoot, paused);
    return { exitCode: 1, summary: auditSummary(paused) };
  } finally {
    try {
      await release();
    } finally {
      await systemState;
    }
  }
}

/** The audit state with one reviewer entry patched. */
const withReviewer = (state, index, patch) => ({
  ...state,
  reviewers: state.reviewers.map((entry) =>
    entry.index === index ? { ...entry, ...patch } : entry,
  ),
});

function errorText(err) {
  const message = typeof err?.message === "string" ? err.message : String(err);
  return message === "" ? "the step failed with an empty error message" : message;
}

async function createIssues({ state, runsRoot, gh, signal }) {
  const frozen = state.consolidation.findings;
  const created = [...(state.created ?? [])];
  const issues = Array.isArray(state.issues) ? [...state.issues] : [];

  for (const finding of frozen) {
    if (issues.some((issue) => sameFindingEntry(issue, finding))) continue;
    const named =
      finding.existingIssue === null
        ? null
        : state.existingIssues.find((issue) => issue.number === finding.existingIssue);
    const existing =
      named ?? state.existingIssues.find((issue) => sameTitle(issue.title, finding.title));
    if (existing) {
      const ownWrite = created.some((entry) => entry.number === existing.number);
      upsertIssue(issues, {
        title: finding.title,
        number: existing.number,
        url: existing.url,
        existing: !ownWrite,
        reviewers: state.reviewers
          .filter((reviewer) => reviewer.status === "succeeded")
          .map((reviewer) => reviewer.kind),
        ...(Array.isArray(finding.sources) ? { sources: finding.sources } : {}),
      });
      state = { ...state, issues: [...issues] };
      await writeState(runsRoot, state);
      continue;
    }

    const alreadyCreated = created.find((entry) => sameFindingEntry(entry, finding));
    if (alreadyCreated) {
      upsertIssue(issues, { ...alreadyCreated, existing: false });
      state = { ...state, issues: [...issues] };
      await writeState(runsRoot, state);
      continue;
    }

    if (signal?.aborted) throw Object.assign(new Error("interrupted"), { isCanceled: true });
    const identity = randomUUID();
    state = {
      ...state,
      pendingCreate: {
        identity,
        title: finding.title,
        ...(Array.isArray(finding.sources) ? { sources: finding.sources } : {}),
      },
    };
    await writeState(runsRoot, state);
    logInfo(`audit ${state.id}: creating issue ${JSON.stringify(finding.title)}`);
    let reply;
    try {
      reply = await gh(
        [
          "issue",
          "create",
          "--title",
          finding.title,
          "--body",
          createdBody({ finding, auditId: state.id, revision: state.revision, identity }),
        ],
        state.repo,
      );
    } catch (err) {
      logError(`audit ${state.id}: issue creation failed: ${err.message}`);
      throw new Pause("issue-create-failed", `the issue creation failed: ${err.message}`);
    }
    if (reply?.status !== 0) {
      logError(`audit ${state.id}: issue creation failed: gh exited ${reply?.status ?? "unknown"}`);
      throw new Pause("issue-create-failed", "the issue creation failed");
    }
    const number = issueNumberFromUrl(reply.stdout);
    if (number === null) {
      logError(`audit ${state.id}: issue creation failed: the reply held no issue number`);
      throw new Pause("issue-create-failed", "the created issue returned no number");
    }
    logInfo(`audit ${state.id}: created issue #${number}`);
    const entry = {
      identity,
      title: finding.title,
      number,
      url: String(reply.stdout).trim(),
      createdAt: new Date().toISOString(),
      ...(Array.isArray(finding.sources) ? { sources: finding.sources } : {}),
    };
    created.push(entry);
    upsertIssue(issues, { ...entry, existing: false });
    state = { ...state, pendingCreate: null, created: [...created], issues: [...issues] };
    await writeState(runsRoot, state);
  }

  state = {
    ...state,
    status: "created",
    pauseReason: null,
    reason: null,
    pendingCreate: null,
    issues,
  };
  await writeState(runsRoot, state);
  return state;
}
