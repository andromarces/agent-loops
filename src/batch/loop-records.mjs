// The batch identity, the progress line, and the loop record shapes shared by the batch start,
// the audit store, and the status read. These helpers keep no run state.
import { randomUUID } from "node:crypto";
import { sameModel } from "../lib/agent-kinds.mjs";
import { redactEnvSecrets, redactTokenUrls } from "../lib/redact.mjs";
import { defaultMode, itemLabel } from "./items.mjs";
import { missingLoopReport } from "./report.mjs";

/** Generates a batch id that is safe as a directory and a branch segment. */
export function newBatchId(now = new Date()) {
  const iso = now.toISOString();
  const stamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return `${stamp}-${randomUUID().slice(0, 8)}`;
}

/** A progress line on stderr, because stdout carries one JSON summary. Secret-named environment values are redacted (ADR 0017). */
export function progress(message) {
  process.stderr.write(`[agent-loop] batch: ${redactEnvSecrets(message)}\n`);
}

export function queuedLoop(paths, id, item, maxSteps) {
  const key = item.key;
  return {
    issue: key,
    key,
    kind: item.kind,
    number: item.number ?? null,
    text: item.text ?? null,
    mode: item.mode ?? defaultMode(item.kind),
    head: item.head ?? null,
    headRefName: item.headRefName ?? null,
    foreign: item.foreign === true,
    prTitle: item.title ?? null,
    taskOverride: item.task ?? null,
    taskText: item.taskText ?? null,
    taskSource: item.taskSource ?? null,
    adrNumber: item.adrNumber ?? null,
    claimState: null,
    status: "queued",
    skipReason: null,
    reason: null,
    attempts: 0,
    branch: item.kind === "pr" ? (item.headRefName ?? `pr-${item.number}`) : `batch/${id}/${key}`,
    workTree: null,
    transcript: paths.transcript(id, key),
    log: null,
    pid: null,
    startTime: null,
    stepsUsed: 0,
    remainingSteps: maxSteps,
    pr: item.kind === "pr" ? item.number : null,
    prUndeclared: null,
    cleanup: null,
    decision: null,
    decisionAnswer: null,
    blockingIssues: [],
    report: null,
  };
}

/**
 * Applies the stored-report rule to one loop checkpoint transition
 * (adr/0251-keep-the-stored-batch-loop-report-attached-to-the-attempt-that-produced-it.md).
 * A caller that stores a report keeps it. A write that starts an attempt, requeues the loop, or
 * advances the attempt count stores no report of an earlier attempt. A write that only ends an
 * attempt the checkpoint was running keeps the report the caller computed for it, and every other
 * write keeps the report the checkpoint holds.
 * @param {object} current the stored loop
 * @param {object} next the loop after the caller's patch
 */
export function transitionLoopReport(current, next) {
  if (next.report !== current.report) return next;
  const attemptsChanged = next.attempts !== current.attempts;
  const statusChanged = next.status !== current.status;
  if (attemptsChanged) return { ...next, report: null };
  if (!statusChanged) {
    return next.status === "queued" || next.status === "running" ? { ...next, report: null } : next;
  }
  const keepsEndedAttempt =
    (current.status === "needs-owner" && (next.status === "failed" || next.status === "skipped")) ||
    (next.status === "needs-owner" && current.status !== "running");
  return keepsEndedAttempt ? next : { ...next, report: null };
}

/**
 * Whether the record status lets the batch release its own claim of the loop. True for failed,
 * skipped, and succeeded with a recorded cleanup. The claim can exist until a release removes it.
 */
export function loopHoldsNoClaim(loop) {
  if (loop?.status === "failed" || loop?.status === "skipped") return true;
  return loop?.status === "succeeded" && loop?.cleanup !== null && loop?.cleanup !== undefined;
}

/**
 * Whether a loop record names an issue item. A record written before item kinds carries no kind and
 * is an issue item, as the batch entry reads it.
 */
export function isIssueLoop(loop) {
  return loop?.kind === undefined || loop.kind === "issue";
}

/**
 * Whether a loop ended at `--setup-cmd` before any attempt started, or a retry of it was interrupted
 * after it recorded the retry launch. `batch resume` can retry this loop, and leaves every other
 * failed loop alone (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
 */
export function isSetupRetry(loop) {
  return (
    (loop?.status === "failed" || loop?.status === "queued") &&
    loop.reason === "setup-failed" &&
    loop.attempts === 0
  );
}

/**
 * The reasons a succeeded loop reads as partial, or an empty list. A finish summary that reports
 * the item not done names one reason. An issue item also names one reason when it holds no pull
 * request, its pull request does not close the issue, or the closing evidence cannot be read
 * (adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md).
 * @returns {string[]}
 */
function partialReasons(loop) {
  if (loop?.status !== "succeeded") return [];
  const reasons = [];
  const notDone = loop.report?.summary?.notDone;
  if (
    typeof notDone === "string" &&
    notDone.trim() !== "" &&
    notDone.trim().toLowerCase() !== "none"
  ) {
    reasons.push("not-done");
  }
  if (isIssueLoop(loop)) {
    if ((loop.pr ?? loop.prUndeclared ?? null) === null) reasons.push("no-pull-request");
    else if (loop.pullRequestClosesIssue === false) {
      reasons.push("pull-request-does-not-close-issue");
    } else if (loop.pullRequestClosesIssue !== true) {
      reasons.push("closing-reference-unread");
    }
  }
  return reasons;
}

/** Applies only the shape rule to every string of a stored checkpoint report (ADR 0275). */
function redactStoredReport(value) {
  if (typeof value === "string") return redactTokenUrls(value);
  if (Array.isArray(value)) return value.map(redactStoredReport);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactStoredReport(item)]),
    );
  }
  return value;
}

/** The label of one configured worker model in a refusal reason. */
export function workerModelLabel(model) {
  return model === null ? "the CLI default (null)" : model;
}

/** One rate-limit progress line naming the loop, model, reset time, and next action. */
export function rateLimitStopLine(issue, model, resetAt, next) {
  return `${itemLabel(issue)}: worker model ${workerModelLabel(model)} rate limited until ${resetAt}, ${next}`;
}

/**
 * Chooses the worker model for a rate-limit resume answer at admission.
 * Returns the usable fallback first, else the transcript model when it is not refused.
 * Sets `blocked` when the transcript model is refused and no usable fallback exists.
 * A review-only loop ignores `blocked`, because it runs no worker.
 */
export function rateLimitResumeModel({ fallbackModel, transcriptModel, isRefused = () => false }) {
  if (fallbackModel !== null && fallbackModel !== undefined) {
    return { model: fallbackModel, blocked: false };
  }
  if (isRefused(transcriptModel)) {
    return { model: transcriptModel, blocked: true };
  }
  return { model: transcriptModel, blocked: false };
}

/**
 * Applies one configured refused worker model to a batch manifest. Null is a valid entry for the
 * CLI default model. Returns the same manifest value when the refusal is already recorded, so the
 * store write is skipped.
 * @param {object} value the manifest
 * @param {string | null | undefined} refusedModel the configured worker model that was refused
 * @param {string | null} [kind] the worker CLI kind
 */
export function applyWorkerModelRefusal(value, refusedModel, kind = null) {
  const model = refusedModel === undefined ? null : refusedModel;
  const models = Array.isArray(value.refusedWorkerModels) ? value.refusedWorkerModels : [];
  if (models.some((entry) => sameModel(kind, entry, model))) return value;
  return { ...value, refusedWorkerModels: [...models, model] };
}

/**
 * Returns the well-formed rate-limited worker model entries of a manifest value. A malformed
 * entry is ignored and reported to `warn` when one is given.
 * @param {unknown} value the manifest field value
 * @param {string | null} [kind] the worker CLI kind
 * @param {((message: string) => void) | null} [warn] warning receiver
 */
export function workerRateLimitsFrom(value, kind = null, warn = null) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warn?.("the rate-limited worker model list is not a list; ignoring it");
    return [];
  }
  const entries = [];
  value.forEach((entry, index) => {
    const model = entry?.model;
    const resetAt = entry?.resetAt;
    const modelOk = model === null || (typeof model === "string" && model.trim() !== "");
    const resetOk =
      typeof resetAt === "string" && resetAt !== "" && Number.isFinite(Date.parse(resetAt));
    if (!entry || typeof entry !== "object" || !modelOk || !resetOk) {
      warn?.(`ignoring malformed rate-limited worker model entry at index ${index}`);
      return;
    }
    entries.push({ model, resetAt });
  });
  return entries;
}

/**
 * Applies one worker model rate-limit entry to a batch manifest. The later reset time wins for
 * one model, and the same manifest value is returned when no entry changes.
 * @param {object} value the manifest
 * @param {string | null | undefined} model the configured worker model
 * @param {string} resetAt the ISO reset time
 * @param {string | null} [kind] the worker CLI kind
 */
export function applyWorkerRateLimit(value, model, resetAt, kind = null) {
  const targetModel = model === undefined ? null : model;
  const modelOk =
    targetModel === null || (typeof targetModel === "string" && targetModel.trim() !== "");
  if (!modelOk || typeof resetAt !== "string" || !Number.isFinite(Date.parse(resetAt))) {
    return value;
  }
  const entries = workerRateLimitsFrom(value.rateLimitedWorkerModels, kind);
  const index = entries.findIndex((entry) => sameModel(kind, entry.model, targetModel));
  if (index >= 0) {
    if (Date.parse(entries[index].resetAt) >= Date.parse(resetAt)) return value;
    const next = entries.slice();
    next[index] = { model: targetModel, resetAt };
    return { ...value, rateLimitedWorkerModels: next };
  }
  return { ...value, rateLimitedWorkerModels: [...entries, { model: targetModel, resetAt }] };
}

export function loopEntry(loop) {
  const partial = partialReasons(loop);
  return {
    issue: loop.issue,
    ...(loop.kind !== undefined && loop.kind !== "issue"
      ? { kind: loop.kind, mode: loop.mode, number: loop.number ?? null }
      : {}),
    status: loop.status,
    skipReason: loop.skipReason,
    reason: loop.reason,
    workTree: loop.workTree?.path ?? null,
    branch: loop.branch,
    task: loop.task ?? null,
    taskText: loop.taskText ?? null,
    taskSource: loop.taskSource ?? null,
    adrNumber: loop.adrNumber ?? null,
    ...(loop.claimState === undefined || loop.claimState === null
      ? {}
      : { claimState: loop.claimState }),
    pr: loop.pr,
    prUndeclared: loop.prUndeclared ?? null,
    attempts: loop.attempts,
    stepsUsed: loop.stepsUsed,
    remainingSteps: loop.remainingSteps,
    log: loop.log,
    transcript: loop.transcript,
    cleanup: loop.cleanup,
    ...(loop.fallbackUsed === true
      ? {
          fallbackUsed: true,
          ...(loop.fallbackReviewer == null ? {} : { fallbackReviewer: loop.fallbackReviewer }),
        }
      : {}),
    ...(loop.fallbackWorkerUsed === true
      ? {
          fallbackWorkerUsed: true,
          ...(loop.fallbackWorkerModel == null
            ? {}
            : { fallbackWorkerModel: loop.fallbackWorkerModel }),
        }
      : {}),
    decision: loop.decision ?? null,
    blockingIssues: loop.blockingIssues ?? [],
    report: redactStoredReport(loop.report ?? missingLoopReport()),
    ...(partial.length === 0 ? {} : { partial: true, partialReasons: partial }),
  };
}
