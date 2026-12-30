// The one foreground supervisor of a batch (ADR 0106 decisions 1, 4, 5, 6, 9, 10, 12). It can
// launch one headless child per item. It prints progress on stderr and returns one summary for
// stdout.
import { stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sameModel } from "../lib/agent-kinds.mjs";
import { canonicalPath, samePath } from "../lib/canonical-path.mjs";
import { resolveContextLimit, warnUncoveredContextLimit } from "../lib/context-limit.mjs";
import { refuseHeldSessions } from "../lib/command-line.mjs";
import { workTreeReadFailure } from "../lib/git-read.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "../lib/checks/gh-api.mjs";
import { boundedRunner } from "../lib/checks/bounded-call.mjs";
import { lastAttemptVouches } from "../lib/gate.mjs";
import { lockHeld, readLockOwner, releaseOwnedLock, tryStateLock } from "../lib/state-lock.mjs";
import {
  pidAlive,
  processStartTime,
  ownerAlive,
  startTimeCache,
} from "../lib/process-identity.mjs";
import { logError, logWarn } from "../lib/log.mjs";
import { redactAndClean } from "../lib/redact.mjs";
import { ownForceCancel } from "../lib/sigint.mjs";
import { originLocation, reserveAdrNumbers } from "./adr-numbers.mjs";
import { removeEmptyDirectory } from "./audit-store.mjs";
import { cleanupLoop } from "./cleanup.mjs";
import { readGhJson } from "./gh-read.mjs";
import {
  createOwnerDecisions,
  MAIN_WORK_TREE_CHANGED_REASON,
  readAnswer,
  readDecision,
} from "./decisions.mjs";
import {
  preflightItemEligibility,
  readPullRequestClosingNumbers,
  readRepositoryIdentity,
  unverifiedAfterInterrupt,
} from "./eligibility.mjs";
import { itemLabel, loopSegment, preparedItems } from "./items.mjs";
import {
  applyWorkerModelRefusal,
  applyWorkerRateLimit,
  isIssueLoop,
  isSetupRetry,
  loopEntry,
  loopHoldsNoClaim,
  progress,
  queuedLoop,
  workerModelLabel,
  workerRateLimitsFrom,
} from "./loop-records.mjs";
import { apiRunner, overlapReportOf } from "./overlap.mjs";
import {
  trialMergeGroupsOf,
  trialMergeNotRunOf,
  trialMergePlanOf,
  trialMergeSkippedGroupsOf,
} from "./trial-merge.mjs";
import { notify as defaultNotify } from "./notifier.mjs";
import {
  createLoopWorkTree,
  createPrWorkTree,
  git as gitRead,
  identityEqual,
  isWorkTreeCleanAndPushed,
  pathIdentity,
  planPrWorkTree,
  readWorkTreeGitState,
  isFailedRead,
  isUnbornHeadRead,
  WORK_TREE_READ_ARGS,
} from "./git.mjs";
import { mainWorkTreeStopEvent } from "../lib/refusal.mjs";
import { reconcileLoop } from "./reconcile.mjs";
import { loopReportFromRead, readLoopReport } from "./report.mjs";
import {
  mainWorkTreeChangedFromData,
  readTranscript,
  reviewerRefusalFromData,
  stepsFromRead,
  transcriptAbortFromData,
  transcriptExitFromData,
  workerNoRouteFromData,
  workerRateLimitedResetAtFromData,
  workerRefusedModelFromData,
} from "./steps.mjs";
import { mapInBatches } from "../lib/map-in-batches.mjs";
import {
  batchPaths,
  createBatchStore,
  parseObject,
  readClaim,
  readLoop,
  readManifest,
  readStoreText,
  releaseOwnClaim,
  updateLoop,
  updateManifest,
} from "./store.mjs";
import { createWaitPolling, POLL_INTERVAL_MS } from "./wait-polling.mjs";
import { createLoopLauncher, PR_BRANCH_REFUSALS } from "./launch.mjs";
import {
  replacementWorkerModel,
  selectionFromTranscriptData,
  spawnHeadless,
  taskIdentityDigest,
  taskWasReplaced,
  uncommittedWorkerNote,
} from "./worker.mjs";
import {
  applyStopControl,
  applyTaskControl,
  endedPullRequest,
  pullRequestOf,
  createSupervisorLease,
  isTransientRemoveError,
  listControlRequests,
  readControlRequest,
  removeControlRequest,
  removeSupervisorLease,
  removeWithRetry,
  withControlGate,
} from "./controls.mjs";

// The batch id stays available here for the tests and the command line.
export { newBatchId } from "./loop-records.mjs";
export { POLL_INTERVAL_MS };

// A needs-owner loop becomes a pending decision and releases its slot
// (adr/0110-release-batch-slots-on-owner-decisions.md decision 1). A waiting loop keeps its
// checkpoint and is re-checked on the poll (adr/0110-release-batch-slots-on-owner-decisions.md
// decision 5).
const TERMINAL = new Set(["succeeded", "skipped", "failed", "stopped"]);
/** The wait between two control-request reads of a live batch. */
const CONTROL_POLL_INTERVAL_MS = 500;
const INTERRUPT_WAIT_MS = 30_000;
/** The most independent reads in flight at once. */
const READ_BATCH_SIZE = 4;

/** The value a store read returns for `value`, so an absent undefined key stays absent. */
function storedValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Waits `ms`, and an abort ends the wait without an error. An already aborted signal waits too. */
function defaultSleep(ms, signal) {
  if (signal?.aborted) return delay(ms);
  return delay(ms, undefined, { signal }).catch((error) => {
    if (error?.name !== "AbortError") throw error;
  });
}

function skippedLoop(paths, id, item, maxSteps, { reason, evidence }) {
  return {
    ...queuedLoop(paths, id, item, maxSteps),
    status: "skipped",
    skipReason: reason,
    reason: evidence,
  };
}

const terminal = (status) => TERMINAL.has(status);
// Whether a resume still acts on this loop: a setup retry, a non-terminal status, or a
// succeeded loop with no recorded cleanup.
const resumeActsOn = (loop) =>
  loop !== null &&
  (isSetupRetry(loop) ||
    !terminal(loop.status) ||
    (loop.status === "succeeded" && loop.cleanup === null));
const loopEnded = (status) => terminal(status) || status === "interrupted";
// The failed line of an aborted loop carries the first line of the abort reason.
const abortDetail = (line) => (line ? `aborted: ${line}` : "aborted");

// The pull request fields that a resume stores outside a settlement. A loop with no stored
// undeclared number keeps its `pr`, so no `batch status` read is added for it. A declaration that
// replaces such a number is stored, so no exit loses both.
const resumedPullRequest = (loop, { pr, prUndeclared }) =>
  loop.prUndeclared != null && pr !== null ? { pr, prUndeclared } : { prUndeclared };

/**
 * The trial-merge plan of a batch, or null when no trial merge is requested. It names the groups
 * to merge, or the reason none runs (adr/0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md).
 */
function trialMergePlanFor({ trialMerge, trialMergeAll, groups = [], loops = [] }) {
  const all = trialMergeAll === true;
  if (!all && trialMerge !== true) return null;
  return trialMergePlanOf({ groups, loops, all });
}

/** Whether two stored JSON values are equal, including both being absent. */
function sameStoredValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function summaryOf(manifest, loops, skipped = new Map()) {
  const keys = Array.isArray(manifest.items)
    ? manifest.items.map((item) => item.key)
    : manifest.issues;
  const entries = keys.map((key) => loops.get(key) ?? skipped.get(key));
  const trialMergeNotRun = trialMergeNotRunOf({
    settings: manifest.settings,
    status: manifest.status,
    trialMergeGroups: manifest.trialMergeGroups,
    overlapGroups: manifest.overlapGroups ?? [],
    loops: entries,
  });
  const trialMergeSkippedGroups = trialMergeSkippedGroupsOf({
    settings: manifest.settings,
    status: manifest.status,
    overlapGroups: manifest.overlapGroups ?? [],
    loops: entries,
  });
  return {
    batchId: manifest.id,
    status: manifest.status,
    overlapGroups: manifest.overlapGroups ?? [],
    overlapIncomplete: manifest.overlapIncomplete ?? [],
    ...(manifest.trialMergeGroups === undefined
      ? {}
      : { trialMergeGroups: manifest.trialMergeGroups }),
    ...(trialMergeNotRun === null ? {} : { trialMergeNotRun }),
    ...(trialMergeSkippedGroups.length === 0 ? {} : { trialMergeSkippedGroups }),
    loops: entries.map((entry) => loopEntry(entry)),
  };
}

function exitCodeOf(manifest, loops) {
  if (manifest.status === "interrupted") return 130;
  if (manifest.status === "paused") return 1;
  return [...loops.values()].some((loop) =>
    ["failed", "needs-owner", "waiting"].includes(loop.status),
  )
    ? 1
    : 0;
}

function isLive(loop) {
  return loop.pid != null;
}

/** The configured worker model of one transcript, or null for the CLI default or an old record. */
function configuredWorkerModelFromData(data) {
  const model = data?.roles?.worker?.model;
  return typeof model === "string" ? model : null;
}

/** The number of attempt segments of one parsed transcript. */
function transcriptSegmentCount(data) {
  if (data === null || typeof data !== "object" || !Array.isArray(data.events)) return null;
  let segments = 1;
  for (const event of data.events) {
    if (event?.type === "continued") segments += 1;
  }
  return segments;
}

async function ownerStillLive(loop, cache) {
  if (!isLive(loop)) return false;
  return ownerAlive({ pid: loop.pid, startTime: loop.startTime }, cache);
}

/**
 * Whether one issue's pull request closes it, or null when the closing evidence cannot be read.
 * The evidence is the same set that the eligibility check reads: closing references, body keywords
 * on a non-default base, and commit messages. An unreadable read logs one warning and never fails
 * the batch (adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md).
 * @returns {Promise<boolean | null>}
 */
async function pullRequestClosesIssue({ gh, repo, issue, pr, repository }) {
  try {
    const { closed, unreadable, incomplete } = await readPullRequestClosingNumbers({
      gh,
      repo,
      number: pr,
      repository: await repository(),
    });
    if (closed.has(issue)) return true;
    if (unreadable.has(issue)) {
      logWarn(
        `issue ${issue}: the closing-reference read of pull request ${pr} names issue ${issue} with no readable repository`,
      );
      return null;
    }
    if (incomplete) {
      logWarn(
        `issue ${issue}: the closing-reference read of pull request ${pr} reached the 250-commit page`,
      );
      return null;
    }
    return false;
  } catch (err) {
    logWarn(
      `issue ${issue}: the closing-reference read of pull request ${pr} failed: ${err?.message ?? err}`,
    );
    return null;
  }
}

/**
 * Reads the frozen head, branch, and fork flag of every pull request item before the manifest is
 * written. A read that fails freezes no head, so `checkItemEligibility` can return
 * `pr-head-unfrozen` for that item.
 */
async function freezePullRequestItems(items, { gh, repo }) {
  return mapInBatches(items, READ_BATCH_SIZE, async (item) => {
    if (item.kind !== "pr") return item;
    try {
      const view = await readGhJson(
        gh,
        [
          "pr",
          "view",
          String(item.number),
          "--json",
          "state,headRefOid,headRefName,isCrossRepository,title",
        ],
        repo,
      );
      if (typeof view?.headRefOid !== "string") {
        return { ...item, head: null, headRefName: null, foreign: false };
      }
      return {
        ...item,
        head: view.headRefOid,
        headRefName: typeof view.headRefName === "string" ? view.headRefName : null,
        foreign: view.isCrossRepository === true,
        title: typeof view.title === "string" ? view.title : null,
      };
    } catch {
      return { ...item, head: null, headRefName: null, foreign: false };
    }
  });
}

const isGitHubHost = (host) => host === "github.com" || host.endsWith(".ghe.com");

/**
 * Refuses when the `gh` account has no push permission on the origin repository
 * (adr/0401-refuse-a-batch-whose-github-account-cannot-push.md). A host other than github.com or
 * `*.ghe.com` is read only when `gh` reports an account for it. One `timeoutMs` limit covers the
 * origin lookup and every `gh` call. A failed or non-boolean permission read warns once. True means
 * that `signal` aborted during the check, which then neither refuses nor warns.
 */
async function requirePushPermission({ gh, repo, gitRun, ssh, signal, timeoutMs }) {
  const limit = AbortSignal.timeout(timeoutMs);
  const lookup = AbortSignal.any([signal, limit]);
  // Null means that the origin names no repository to read.
  const location = await originLocation(repo, gitRun, lookup, {
    ssh,
    signal: lookup,
    timeoutMs,
  }).catch((err) => {
    if (!err?.usage && err?.name !== "AbortError") throw err;
    return null;
  });
  const { host, slug } = location ?? {};
  // A failed read gives undefined. Its error text can hold a token or an account name.
  const read = (args) =>
    readGhJson(apiRunner(gh, host), args, repo, { signal: limit }).catch(() => undefined);
  // `--no-refresh` keeps a cancel from ending a token refresh. An older `gh` confirms no host.
  const confirmed =
    location !== null &&
    (isGitHubHost(host) ||
      (await read([
        "auth",
        "status",
        "--hostname",
        host,
        "--json",
        "hosts",
        "--jq",
        ".hosts | length > 0",
        "--no-refresh",
      ])) === true);
  // `tojson` keeps the type, so the string "false" does not print as the Boolean.
  const push = confirmed
    ? await read(["api", `repos/${slug}`, "--jq", ".permissions.push | tojson"])
    : undefined;
  // A cancel at any point of the check wins over its result.
  if (signal.aborted) return true;
  if (!confirmed) return false;
  if (push === false) {
    throw Object.assign(
      new Error(
        `The GitHub account of gh has no push permission on ${host}/${slug}. Use an account that can push.`,
      ),
      { usage: true },
    );
  }
  if (push !== true) {
    logWarn(`the push permission on ${host}/${slug} could not be read, so the batch continues`);
  }
  return false;
}

/**
 * Starts or resumes one batch. Returns `{ exitCode, summary }`. Every state write is a checkpoint
 * event; a quiet interval writes nothing.
 */
export async function runBatch(options) {
  const paths = batchPaths(options.runsRoot);
  const run = {
    stopListening: () => {},
    hasLiveChildren: () => false,
    stopAfterThrow: async () => {},
    canceledResult: () => null,
    unownedInterrupt: () => false,
    halt: () => {},
    lease: null,
    createLease: async (signal) => {
      if (run.lease !== null) return;
      const id = options.prepared.id;
      try {
        await withControlGate(
          { paths, batchId: id },
          async () => {
            // The gate runs with no parent creation, so a removal that already deleted the store
            // leaves it deleted. A missing batch.json under the gate also refuses a stranded path,
            // and removal takes the same gate before it renames the store.
            if ((await stat(paths.manifest(id)).catch(() => null)) === null) {
              throw Object.assign(new Error(`No batch ${id}.`), { usage: true });
            }
            run.halt();
            // Recorded under the gate, so a failed gate release still leaves the removal its path.
            run.lease = await createSupervisorLease({ paths, batchId: id });
          },
          { createParent: false, signal },
        );
      } catch (err) {
        // A removal between the gate's parent check and its lock write surfaces as a raw ENOENT.
        // Only that missing-store case maps to the unknown-batch usage error.
        if (err?.code === "ENOENT") {
          throw Object.assign(new Error(`No batch ${id}.`), { usage: true });
        }
        throw err;
      }
    },
  };
  let keepListeners = false;
  try {
    return await runBatchWithListeners(options, run);
  } catch (err) {
    const canceled = run.canceledResult(err);
    if (canceled !== null) return canceled;
    // A throw ends live children the same way the first SIGINT does, then rethrows it.
    await run.stopAfterThrow();
    // A live child keeps its listeners so a later interrupt still reaches it.
    keepListeners = run.hasLiveChildren();
    throw err;
  } finally {
    if (!keepListeners) run.stopListening();
    await run.releaseLocks?.();
    if (run.lease !== null) {
      // An interrupted resume that owns no batch keeps its result over a failed removal.
      await removeSupervisorLease(run.lease).catch((err) => {
        if (!run.unownedInterrupt()) throw err;
        const cause = err?.message ?? err;
        logWarn(`batch ${options.prepared.id}: the supervisor lease removal failed: ${cause}`);
      });
    }
  }
}

/**
 * The run itself. `run.stopListening` and `run.hasLiveChildren` are set once the run installs its
 * listeners. The caller keeps both listeners while a live child remains.
 */
async function runBatchWithListeners({ prepared, runsRoot, gh, deps = {} }, run) {
  const paths = batchPaths(runsRoot);
  const id = prepared.id;
  const unknownBatch = () => Object.assign(new Error(`No batch ${id}.`), { usage: true });
  // A store write must refuse to recreate a store that a removal deleted. Only the missing-store
  // ENOENT maps to the unknown-batch usage error; every other error is unchanged.
  const guardResumeWrite = async (write) => {
    try {
      return await write();
    } catch (err) {
      if (err?.code === "ENOENT") throw unknownBatch();
      throw err;
    }
  };
  const removeControl = deps.removeControlRequest ?? removeControlRequest;
  let manifest;
  const loops = new Map();
  let start = true;
  // A resume of a batch that had already reached completed or failed runs no root removal
  // (issue #2022 review). It can release a left claim at finalization. A setup retry also does
  // new work on an ended batch and reaches the completion report again
  // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
  let terminalAtStart = false;
  let interrupted = false;
  // Only a resume can be unowned. It takes ownership later, and an interrupt before that stores no
  // batch status
  // (adr/0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md).
  let owned = !prepared.resume;
  // The summary of the last status write that this command landed before it owned the batch. It
  // holds the loops of that write, so no later read changes it.
  let landedSummary = null;
  let hard = false;
  // A second SIGINT releases the throw cleanup from its wait, as decision 9 requires.
  let releaseHard = () => {};
  const hardStop = new Promise((resolve) => {
    releaseHard = resolve;
  });
  const lockSkipped = new Set();
  let pausedReason = null;
  const notifier = deps.notifier ?? defaultNotify;
  const sendNotification = async (event) => {
    try {
      await notifier(event);
    } catch (err) {
      logWarn(`the notification failed: ${err?.message ?? err}`);
    }
  };

  // One notification per entry into the state where no loop is queued or running and at least one
  // loop waits on an owner merge (adr/0127-notify-when-only-owner-merges-remain.md). A loop that
  // becomes queued or running clears the mark.
  let ownerMergeSent = false;
  const notifyOwnerMergeOnly = async () => {
    if (interrupted || hard) return;
    const records = [...loops.values()];
    if (records.some((loop) => loop.status === "queued" || loop.status === "running")) {
      ownerMergeSent = false;
      return;
    }
    const waitingLoops = records.filter((loop) => loop.status === "waiting");
    if (waitingLoops.length === 0 || ownerMergeSent) return;
    ownerMergeSent = true;
    const described = waitingLoops.map((loop) => {
      const blockers = (loop.blockingIssues ?? []).map((blocker) => {
        const pr = loops.get(blocker)?.pr;
        return Number.isInteger(pr) ? `${blocker} (PR #${pr})` : String(blocker);
      });
      return `${itemLabel(loop.issue)} waits for ${blockers.length === 0 ? "an unknown blocker" : blockers.join(", ")}`;
    });
    progress(`owner merges remain: ${described.join("; ")}`);
    await sendNotification({
      kind: "owner-merge",
      title: "Batch waits for owner merges",
      text: `Batch ${id} has no queued or running loop. ${described.join(". ")}.`,
    });
  };

  // The run controller and interruption state exist here, so preflight reads see the run signal.
  const controller = new AbortController();
  // The second interrupt aborts it, so a Windows step of a command does not delay that interrupt.
  const forceCancel = ownForceCancel(controller.signal);
  const active = new Map();
  const children = new Map();
  const slots = new Set();
  const waiting = new Set();
  const pendingDecisions = new Set();
  const remaining = new Set();
  const controlIntent = new Map();
  const launching = new Set();
  const fallbackLaunched = new Map();
  // The primary and fallback worker models of the batch. Refused entries name the configured
  // worker model of a transcript, with null for the CLI default; the manifest keeps the set so
  // resume keeps it.
  const primaryWorkerModel = prepared.roles?.worker?.model ?? null;
  const workerKind = prepared.roles?.worker?.kind ?? null;
  const batchFallbackWorkerModel =
    typeof prepared.fallbackWorkerModel === "string" ? prepared.fallbackWorkerModel : null;
  // One warning at the start of the batch, also for a CLI that only the fallback reviewer uses
  // (ADR 0414).
  warnUncoveredContextLimit(resolveContextLimit(prepared.contextLimitTokens ?? null), [
    ...["orchestrator", "worker", "reviewer"].map((role) => [role, prepared.roles?.[role]?.kind]),
    ["fallback reviewer", prepared.fallbackReviewer?.kind],
  ]);
  const refusedWorkerModels = () =>
    Array.isArray(manifest?.refusedWorkerModels) ? manifest.refusedWorkerModels : [];
  const isWorkerModelRefused = (model) =>
    refusedWorkerModels().some((entry) => sameModel(workerKind, entry, model));
  const wallNow = deps.wallNow ?? (() => Date.now());
  const warnRateLimit = (message) => logWarn(`batch ${id}: ${message}`);
  const rateLimitedWorkerModels = (warn = null) =>
    workerRateLimitsFrom(manifest?.rateLimitedWorkerModels, workerKind, warn);
  const isWorkerModelRateLimited = (model) =>
    rateLimitedWorkerModels().some(
      (entry) => sameModel(workerKind, entry.model, model) && Date.parse(entry.resetAt) > wallNow(),
    );
  const validateManifestRateLimits = () => {
    if (manifest === undefined || manifest.rateLimitedWorkerModels === undefined) return;
    const entries = rateLimitedWorkerModels(warnRateLimit);
    if (JSON.stringify(entries) !== JSON.stringify(manifest.rateLimitedWorkerModels)) {
      manifest = { ...manifest, rateLimitedWorkerModels: entries };
    }
  };
  // One usable-fallback rule serves fresh selection, loop fallback, the child flag, and admission.
  const usableWorkerFallback = (sourceModel = undefined) => {
    if (batchFallbackWorkerModel === null) return null;
    if (sourceModel !== undefined && sameModel(workerKind, batchFallbackWorkerModel, sourceModel)) {
      return null;
    }
    if (sameModel(workerKind, batchFallbackWorkerModel, primaryWorkerModel)) return null;
    if (isWorkerModelRefused(batchFallbackWorkerModel)) return null;
    if (isWorkerModelRateLimited(batchFallbackWorkerModel)) return null;
    return batchFallbackWorkerModel;
  };
  const freshWorkerModel = () => {
    const primaryRefused = isWorkerModelRefused(primaryWorkerModel);
    const primaryRateLimited = isWorkerModelRateLimited(primaryWorkerModel);
    if (!primaryRefused && !primaryRateLimited) return primaryWorkerModel;
    const fallback = usableWorkerFallback();
    if (fallback !== null) return fallback;
    if (
      primaryRefused &&
      batchFallbackWorkerModel !== null &&
      isWorkerModelRefused(batchFallbackWorkerModel)
    ) {
      return batchFallbackWorkerModel;
    }
    return primaryWorkerModel;
  };
  const refreshRefusedWorkerModels = async () => {
    const file = batchPaths(runsRoot).manifest(id);
    const stored = parseObject(await readStoreText(file), file);
    if (stored === null) return;
    manifest = {
      ...manifest,
      refusedWorkerModels: Array.isArray(stored.refusedWorkerModels)
        ? stored.refusedWorkerModels
        : [],
      rateLimitedWorkerModels: workerRateLimitsFrom(
        stored.rateLimitedWorkerModels,
        workerKind,
        warnRateLimit,
      ),
    };
  };
  const recordWorkerModelRefusal = async (refusedModel) => {
    const updated = await writeManifest((value) =>
      applyWorkerModelRefusal(value, refusedModel, workerKind),
    );
    manifest = updated.manifest;
  };
  // The refused and configured worker model of an accounted final refusal, or null (ADR 0274).
  const accountedWorkerRefusal = (loop, data, steps) => {
    const refusedWorkerModel = workerRefusedModelFromData(data);
    if (refusedWorkerModel === null || !steps.ok) return null;
    if (transcriptSegmentCount(data) !== loop?.attempts) return null;
    return { refusedWorkerModel, configuredModel: configuredWorkerModelFromData(data) };
  };
  const recordWorkerRateLimit = async (model, resetAt) => {
    const updated = await writeManifest((value) =>
      applyWorkerRateLimit(value, model, resetAt, workerKind),
    );
    manifest = updated.manifest;
  };
  // Records an accounted worker refusal (ADR 0381) or rate limit (ADR 0380) before a live
  // settlement returns.
  const recordLiveWorkerModelStop = async (loop, transcript, steps) => {
    if (loop === null || transcript === null) return;
    const data = transcript.ok ? transcript.data : null;
    const accounted = accountedWorkerRefusal(loop, data, steps);
    if (accounted !== null) {
      await recordWorkerModelRefusal(accounted.configuredModel);
      return;
    }
    const resetAt = workerRateLimitedResetAtFromData(data);
    if (resetAt === null || !steps.ok || transcriptSegmentCount(data) !== loop.attempts) return;
    await recordWorkerRateLimit(configuredWorkerModelFromData(data), resetAt);
  };
  const workerFallbackFor = (sourceModel) => usableWorkerFallback(sourceModel);
  // The live finish and the resumed path share this helper for the no-route stop.
  // A changed main work tree is an owner decision first (ADR 0246), so it keeps its stop.
  const workerAbortedFallback = (data, exitCode, matched) => {
    if (!matched(data)) return null;
    if (mainWorkTreeChangedFromData(data, exitCode) !== null) return null;
    return workerFallbackFor(configuredWorkerModelFromData(data));
  };
  // No-route can select a usable fallback for this loop. It records no refusal and leaves fresh
  // model selection unchanged.
  const workerNoRouteFallback = (data, exitCode) =>
    workerAbortedFallback(data, exitCode, workerNoRouteFromData);
  // The one order after a worker model refusal (ADR 0282). The caller records the refused model
  // first. A reported main work tree change takes the ADR 0246 owner stop before any fallback,
  // with or without a usable fallback. Only an answered stop whose gate passed lets the fallback
  // apply. The live finish and the resumed path share this rule.
  const workerRefusalStep = async ({ changed, resumed, fallback, stop }) => {
    if (changed !== null && !resumed) return (await stop()) ? "stopped" : "gate-refused";
    return fallback === null ? "no-fallback" : "fallback";
  };
  const isFallbackWorkerModel = (model) =>
    batchFallbackWorkerModel !== null &&
    !sameModel(workerKind, primaryWorkerModel, batchFallbackWorkerModel) &&
    sameModel(workerKind, model, batchFallbackWorkerModel);
  const workerModelRefusedReason = (model) => `worker-model-refused: ${workerModelLabel(model)}`;
  const controlApplied = new Set();
  // The interrupted loops that the stop gate holds in this run (ADR 0405).
  const heldStops = new Set();
  // The transcript read of each task replacement settlement, for the stop gate of its relaunch.
  const settledReads = new Map();
  // The launches that still owe the claim decision of their end.
  const launchEnds = new Map();
  const releaseEndedClaims = async (reads = null, reportHeld = false) => {
    for (const issue of manifest.issues) {
      if (children.has(issue) || active.has(issue) || launchEnds.has(issue)) continue;
      let current;
      try {
        const cached = reads?.get(issue);
        current =
          cached !== undefined && cached === loops.get(issue)
            ? cached
            : await readLoop(runsRoot, id, issue);
      } catch (err) {
        logWarn(`${itemLabel(issue)}: the loop record could not be read: ${err?.message ?? err}`);
        continue;
      }
      if (children.has(issue) || active.has(issue) || launchEnds.has(issue)) continue;
      if (current === null || !loopHoldsNoClaim(current)) continue;
      loops.set(issue, current);
      try {
        const released = await releaseOwnClaim(runsRoot, prepared.repoKey, issue, id);
        if (!released && reportHeld) {
          const claim = await readClaim(runsRoot, prepared.repoKey, issue);
          if (
            claim.exists &&
            claim.parsed &&
            claim.record.batchId === id &&
            claim.live &&
            claim.record.pid !== process.pid
          ) {
            logWarn(
              `${itemLabel(issue)}: a live process holds the claim of this batch; a later batch resume releases it`,
            );
          }
        }
      } catch (err) {
        logWarn(`${itemLabel(issue)}: the claim could not be released: ${err?.message ?? err}`);
      }
    }
  };
  // The loops whose stopped checkpoint this supervisor wrote itself.
  const stoppedHere = new Set();
  const loopLocks = new Map();
  const ownLoopLockNonces = new Set();
  const pendingRequeue = new Set();
  const pendingControlCleanup = new Set();
  const controlSettling = new Set();
  // A replaced loop becomes schedulable only after both its lock and control cleanup are gone.
  const requeueReplacement = (issue) => {
    if (loopLocks.has(issue) || pendingControlCleanup.has(issue)) pendingRequeue.add(issue);
    else remaining.add(issue);
  };
  const enqueueIfClean = (issue) => {
    if (loopLocks.has(issue) || pendingControlCleanup.has(issue)) return;
    if (pendingRequeue.delete(issue)) remaining.add(issue);
  };

  const forward = (signal) => {
    for (const child of children.values()) {
      if (signal === "SIGKILL") child.hardKill?.();
      else child.kill?.("SIGINT");
    }
  };
  const interrupt = (reason) => {
    if (interrupted) return;
    interrupted = true;
    progress("interrupted: stopping new launches and forwarding SIGINT");
    controller.abort(reason);
    forward("SIGINT");
  };
  // The first interrupt, from a signal or a throw, arms the hard-kill bound of every live child.
  const beginStop = () => {
    if (interrupted) return;
    interrupt();
    for (const [issue, child] of children) {
      const timer = setTimeout(() => {
        if (children.has(issue)) child.hardKill?.();
      }, INTERRUPT_WAIT_MS);
      timer.unref?.();
    }
  };
  const onSigInt = () => {
    if (!interrupted) beginStop();
    else if (!hard) {
      hard = true;
      progress("second interrupt: ending the child trees now");
      forceCancel();
      forward("SIGKILL");
      releaseHard();
    }
  };
  const onExternalAbort = () => interrupt(deps.signal.reason);
  // A console close leaves a few seconds, so it acts as both SIGINT presses at once. The second
  // press makes one synchronous, bounded kill attempt per registered child tree. A child still in
  // its spawn gets the cooperative cancel when it registers (ADR 0366).
  const onConsoleClose = () => {
    onSigInt();
    onSigInt();
  };
  // On Windows, Ctrl+Break counts as a SIGINT of the batch (ADR 0366).
  const signalListeners = { SIGINT: onSigInt };
  if ((deps.platform ?? process.platform) === "win32") {
    signalListeners.SIGBREAK = onSigInt;
    signalListeners.SIGHUP = onConsoleClose;
  }
  const installedSignals = deps.installSignal === false ? [] : Object.entries(signalListeners);
  const stopListening = () => {
    for (const [name, listener] of installedSignals) process.removeListener(name, listener);
    if (deps.signal) deps.signal.removeEventListener("abort", onExternalAbort);
  };
  run.hasLiveChildren = () => children.size > 0;
  run.stopListening = stopListening;
  for (const [name, listener] of installedSignals) process.on(name, listener);
  if (deps.signal) {
    if (deps.signal.aborted) interrupt(deps.signal.reason);
    else deps.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const ghTimeoutMs = deps.ghTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  gh = boundedRunner(gh, ghTimeoutMs, controller.signal);

  // The default work-tree root of a batch, derived from the manifest so a resume names it too.
  const defaultWorkTreeRoot = () =>
    join(dirname(manifest.repo), `${basename(manifest.repo)}-batch-${manifest.id}`);

  // One repository identity read per command, shared by the delivery checks. A failed read is not
  // cached, so the next succeeded loop tries again.
  let repositoryRead = null;
  const repositoryIdentity = () => {
    if (repositoryRead === null) {
      repositoryRead = readRepositoryIdentity({ gh, repo: manifest.repo }).catch((err) => {
        repositoryRead = null;
        throw err;
      });
    }
    return repositoryRead;
  };

  // Removes the batch root only when the batch ran on the default root and it is empty. The
  // recorded path and the derived default are compared as text, without resolving a link: a
  // canonical comparison would treat a link from the default path to a user root as proof that
  // the batch used the default. The lstat guard reads the derived path itself, so a link there
  // is never removed or followed. A root the user passed with --work-tree-root is not the
  // derived default and stays.
  const removeDefaultWorkTreeRoot = async () => {
    if (typeof manifest.repo !== "string" || typeof manifest.workTreeRoot !== "string") return;
    const expected = defaultWorkTreeRoot();
    if (!samePath(resolve(manifest.workTreeRoot), resolve(expected))) return;
    const removal = await removeEmptyDirectory(expected);
    if (removal.removed) {
      progress(`batch ${manifest.id}: removed the empty work-tree root`);
    } else if (removal.reason !== null) {
      logWarn(`batch ${manifest.id}: kept the work-tree root: ${removal.reason}`);
    }
  };

  // A skip remembers a lock that was held at one moment. It clears only when the lock path is
  // absent at both stats around a fresh checkpoint read, and that checkpoint is final: a status
  // no resume can still act on. A malformed, unreadable, or erroring lock, a lock that
  // reappears, a read failure, and every status a resume can act on keep the skip, so the batch
  // stays paused with the held-lock reason
  // (adr/0117-state-the-held-lock-paused-rule-and-its-precedence.md).
  const statLoopLock = deps.statLoopLock ?? ((file) => stat(file));
  const lockPathAbsent = async (file) => {
    try {
      await statLoopLock(file);
      return false;
    } catch (err) {
      return err?.code === "ENOENT";
    }
  };
  const dropFinishedLockSkips = async () => {
    // Deleting the current entry is safe while iterating a Set, and nothing is added here.
    for (const issue of lockSkipped) {
      const file = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
      if (!(await lockPathAbsent(file))) continue;
      let loop;
      try {
        loop = await readLoop(runsRoot, id, issue);
      } catch {
        continue;
      }
      if (loop === null || resumeActsOn(loop)) continue;
      if (!(await lockPathAbsent(file))) continue;
      // The later status branches read this loop, so they must see the persisted one.
      loops.set(issue, loop);
      lockSkipped.delete(issue);
    }
  };

  // Every path that ends the batch uses this finalization.
  // A resume after an answer reports the same status, summary, exit code, and one completion
  // notification.
  const finalizeBatch = async () => {
    // The status selection can await. Capture what an interrupt at entry would have left, so a
    // later interrupt restores it instead of reporting a reason from a check it cut short
    // (adr/0117-state-the-held-lock-paused-rule-and-its-precedence.md).
    const pausedReasonAtEntry = pausedReason;
    const loopsAtEntry = new Map(loops);
    const lockSkippedAtEntry = new Set(lockSkipped);
    if (!interrupted && pausedReason === null) await dropFinishedLockSkips();
    await releaseEndedClaims(null, true);
    let status;
    if (interrupted) status = "interrupted";
    else if (pausedReason !== null) status = "paused";
    else if (
      lockSkipped.size > 0 ||
      [...loops.values()].some((loop) => loop.status === "running")
    ) {
      status = "paused";
      pausedReason ??= "a loop is owned by another resume";
    } else if (
      [...loops.values()].some((loop) => ["waiting", "needs-owner"].includes(loop.status))
    ) {
      status = "waiting";
    } else if ([...heldStops].some((issue) => loops.get(issue)?.status === "interrupted")) {
      status = "paused";
      pausedReason ??= "a loop is held, see its reason";
    } else if ([...loops.values()].some((loop) => loop.status === "failed")) {
      status = "failed";
    } else if (
      loopLocks.size > 0 ||
      pendingRequeue.size > 0 ||
      pendingControlCleanup.size > 0 ||
      [...loops.values()].some((loop) => loop.status === "queued")
    ) {
      status = "paused";
      pausedReason ??= "a replacement cleanup is incomplete";
    } else {
      const residualLock = await inspectResidualLoopLocks();
      const residualControl = residualLock === null ? await inspectResidualControlFiles() : null;
      const residual = residualLock ?? residualControl;
      if (residual === null) status = "completed";
      else {
        status = "paused";
        pausedReason ??= residual;
        // An interrupt drops the reason, so the log keeps it.
        if (interrupted) logWarn(`batch ${id}: the residual check failed: ${residual}`);
      }
    }
    // An interrupt can arrive during any await of the status selection, including the residual
    // lock and control checks. It wins before the status is read or stored, and restores the state
    // of the top branch so no reason of a cut-short check is stored beside it.
    if (interrupted) {
      status = "interrupted";
      pausedReason = pausedReasonAtEntry;
      loops.clear();
      for (const [issue, loop] of loopsAtEntry) loops.set(issue, loop);
      lockSkipped.clear();
      for (const issue of lockSkippedAtEntry) lockSkipped.add(issue);
    }
    const storedTrialBefore = manifest.trialMergeGroups;
    // The generation a finalizer read. A clear that lands while this command computes invalidates
    // the read, so its older report and status are never written
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    const completionEpochBefore = manifest.completionEpoch;
    // A successful setup retry clears the stored completion state. The normal first-completion
    // path below then computes the report and trial again from the current pull requests
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    const completionCleared = manifest.completionCleared === true;
    let staleCompletion = false;
    let cancelled = interrupted;
    let overlap = null;
    let trial = null;
    // A retry batch decides from the persisted manifest as it stands now, under the store lock.
    // A stored report or trial that the retry did not clear is reused, so an identical trial never
    // runs a second time. A batch with no retry keeps its decision from the resume snapshot
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    let refreshedCompletion;
    if (
      completionEpochBefore !== undefined ||
      completionCleared ||
      (manifest.setupRetryIssues?.length ?? 0) > 0
    ) {
      const decision = await writeManifest((value) => value, { createParent: false });
      if (decision.manifest !== undefined) manifest = decision.manifest;
      if (!sameStoredValue(manifest.completionEpoch, completionEpochBefore)) {
        staleCompletion = true;
      }
      refreshedCompletion =
        !staleCompletion &&
        (manifest.completionCleared === true ||
          (manifest.overlapGroups === undefined && manifest.trialMergeGroups === undefined));
    } else {
      refreshedCompletion = !terminalAtStart;
    }
    if ((status === "completed" || status === "failed") && refreshedCompletion) {
      overlap = await overlapReportOf({ loops: [...loops.values()], gh, repo: manifest.repo });
      const plan = trialMergePlanFor({
        trialMerge: manifest.settings?.trialMerge === true,
        trialMergeAll: manifest.settings?.trialMergeAll === true,
        groups: overlap.groups,
        loops: [...loops.values()],
      });
      if (!interrupted && plan !== null && plan.groups.length > 0) {
        const runTrialMerge = deps.trialMergeGroupsOf ?? trialMergeGroupsOf;
        try {
          trial = await runTrialMerge({
            groups: plan.groups,
            loops: [...loops.values()],
            repo: manifest.repo,
            base: manifest.base,
            workTreeRoot: manifest.workTreeRoot,
            setupCmd: manifest.settings.setupCmd ?? null,
            setupTimeout: manifest.settings.setupTimeout ?? null,
            testCmd: manifest.settings.testCmd ?? null,
            testCmdTimeout: manifest.settings.testCmdTimeout ?? null,
            signal: controller.signal,
            deps,
          });
        } catch (err) {
          logWarn(`the trial merge failed: ${err?.message ?? err}`);
        }
      }
      // A cancel during the read or the trial keeps the cleared state, so the next resume
      // computes the report and trial again.
      if (interrupted) {
        cancelled = true;
        status = "interrupted";
        overlap = null;
        trial = null;
      }
    }
    const updated = await writeManifest(
      (value) => {
        // A retry clear after this command read the manifest invalidates the read. The older
        // finalizer refuses every field, so the cleared state stays for the next resume
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        if (!sameStoredValue(value.completionEpoch, completionEpochBefore)) {
          staleCompletion = true;
          return undefined;
        }
        // A finalizer never moves a batch that another process recorded terminal, so a cancel of
        // this command cannot undo a completion that already stored its report. The checks run under
        // the batch lock, on the value the write would replace.
        const recorded = value.status === "completed" || value.status === "failed";
        if (recorded && value.status !== status) return undefined;
        // The first-completion rule: save the report only when none is stored, and save the trial
        // with it. A concurrent finalizer's trial stays. A cleared retry batch has no stored report,
        // so this path recomputes it and removes the clear marker
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        const savesOverlap = overlap !== null && value.overlapGroups === undefined;
        const trialUnchanged = sameStoredValue(value.trialMergeGroups, storedTrialBefore);
        const clearsMarker = completionCleared && !cancelled;
        return {
          ...value,
          status,
          ...(pausedReason === null ? {} : { pauseReason: pausedReason }),
          ...(savesOverlap
            ? {
                overlapGroups: overlap.groups,
                overlapIncomplete: overlap.incomplete,
                ...(trialUnchanged ? { trialMergeGroups: trial ?? undefined } : {}),
              }
            : {}),
          ...(clearsMarker ? { completionCleared: undefined } : {}),
        };
      },
      { createParent: false },
    );
    manifest = updated.manifest;
    const complete = status === "completed" || status === "failed";
    // Every refusal point returns through this one path. It reads the persisted manifest and every
    // current loop record again, so a stale finalizer never mixes its older loop results into the
    // result and returns the exit code of the state the newer epoch stored
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    const currentResult = async () => {
      manifest = (await readManifest(runsRoot, id)) ?? manifest;
      for (const issue of manifest.issues) {
        const current = await readLoop(runsRoot, id, issue);
        if (current !== null) loops.set(issue, current);
      }
      return { exitCode: exitCodeOf(manifest, loops), summary: summaryFrom(manifest) };
    };
    if (complete && !staleCompletion && manifest.completionNotified !== true) {
      if (!sameStoredValue(manifest.completionEpoch, completionEpochBefore)) {
        staleCompletion = true;
      } else {
        const counts = { succeeded: 0, failed: 0, skipped: 0 };
        for (const loop of loops.values()) {
          if (loop.status in counts) counts[loop.status] += 1;
        }
        await sendNotification({
          kind: "batch-completed",
          title: "Batch complete",
          text: `Batch ${id} finished with status ${status}. Succeeded: ${counts.succeeded}. Failed: ${counts.failed}. Skipped: ${counts.skipped}.`,
        });
        // A clear while this command awaited the notification starts a newer epoch. The older
        // command then refuses this mark and stops every later side effect, so the newer
        // completion still sends its own notification
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        let markRefused = false;
        manifest = (
          await guardResumeWrite(() =>
            writeManifest(
              (value) => {
                if (!sameStoredValue(value.completionEpoch, completionEpochBefore)) {
                  markRefused = true;
                  return undefined;
                }
                if (value.completionNotified === true) return undefined;
                return { ...value, completionNotified: true };
              },
              { createParent: false },
            ),
          )
        ).manifest;
        if (markRefused) staleCompletion = true;
      }
    }
    // A batch that was already completed or failed when a resume started runs no root removal:
    // its removal already ran or never applied. The claim sweep can still release a left claim.
    // Only a retry creates the epoch or the retry marker, so only then is the manifest read again
    // right before the removal. A no-retry batch uses the value the final status write already
    // returned and adds no read. A clear that lands after the status write stops the removal
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    if (complete && !terminalAtStart && !staleCompletion) {
      if (
        completionEpochBefore !== undefined ||
        manifest.completionCleared === true ||
        (manifest.setupRetryIssues?.length ?? 0) > 0
      ) {
        const current = await readManifest(runsRoot, id);
        if (current !== null) manifest = current;
        if (!sameStoredValue(manifest.completionEpoch, completionEpochBefore)) {
          staleCompletion = true;
        }
      }
      if (!staleCompletion) await removeDefaultWorkTreeRoot();
    }
    if (staleCompletion) return await currentResult();
    return {
      // A cancel keeps the interrupt result, whatever another process stored.
      exitCode: cancelled ? 130 : exitCodeOf(manifest, loops),
      summary: summaryFrom(manifest),
    };
  };

  // A throw with no live child writes nothing, as before. Otherwise it stops every live child,
  // waits for its finish path, and marks the batch interrupted. A cleanup failure is logged and
  // never replaces the original error.
  run.stopAfterThrow = async () => {
    if (children.size === 0) return;
    try {
      beginStop();
      const pending = [];
      for (const [issue, child] of children) {
        const registered = active.get(issue);
        if (registered !== undefined) {
          pending.push(registered);
          continue;
        }
        const settling = settleChild(issue, child, () => true);
        // The handler logs a failure that arrives before or after a second SIGINT ends the wait.
        settling.catch((err) => logError(`the child cleanup failed: ${err?.message ?? err}`));
        pending.push(settling);
      }
      await Promise.race([Promise.allSettled(pending), hardStop.then(() => null)]);
      await finalizeBatch();
    } catch (err) {
      logError(`the throw cleanup failed: ${err?.message ?? err}`);
    }
  };

  // One push permission check per command ("Push permission" in docs/reference/batch.md). A
  // review-only item pushes nothing. An earlier interrupt keeps its present path. True means that a
  // cancel arrived during the check.
  const checkPushPermission = async (items) => {
    if (interrupted || items.every((item) => item.mode === "review-only")) return false;
    return requirePushPermission({
      gh,
      repo: prepared.repo,
      gitRun: deps.gitRun ?? gitRead,
      ssh: deps.ssh,
      signal: controller.signal,
      timeoutMs: ghTimeoutMs,
    });
  };
  // The result of a command that a cancel ends before it owns the batch.
  const interruptBeforeWrite = (entries) => {
    progress(`batch ${id}: interrupted before this command owned the batch`);
    // A resume states no missing trial merge result, because another supervisor can record one
    // after the manifest read.
    const trialMergeNotRun = prepared.resume
      ? null
      : trialMergeNotRunOf({
          settings: {
            trialMerge: prepared.trialMerge === true,
            trialMergeAll: prepared.trialMergeAll === true,
          },
          status: "interrupted",
        });
    return {
      exitCode: 130,
      summary: {
        batchId: id,
        status: "interrupted",
        ...(trialMergeNotRun === null ? {} : { trialMergeNotRun }),
        loops: entries.map((loop) => loopEntry(loop)),
      },
    };
  };
  const summaryFrom = (value) =>
    summaryOf(value, loops, new Map((value.skipped ?? []).map((loop) => [loop.key, loop])));
  const unownedInterrupt = () => !owned && interrupted;
  run.unownedInterrupt = unownedInterrupt;
  const halted = new Error("interrupted before this command owned the batch");
  // Stops an unowned interrupted resume. A loop record write of the step in flight does not call it.
  const halt = () => {
    if (unownedInterrupt()) throw halted;
  };
  run.halt = halt;
  // The result of an interrupted resume that does not own the batch.
  const unownedResult = () =>
    landedSummary === null
      ? interruptBeforeWrite([...loops.values()])
      : { exitCode: 130, summary: landedSummary };
  // Only a rename that changes the status counts as a landed status write. A rename that changes it
  // to `running`, or adds a setup retry mark to a `running` batch, gives the resume the batch.
  const landed = (value, previous) => {
    const moved = value.status !== previous.status;
    const retries = (record) => record.setupRetryIssues?.length ?? 0;
    const marked = moved || retries(value) > retries(previous);
    if (marked && value.status === "running") owned = true;
    if (!owned && moved) landedSummary = storedValue(summaryFrom(value));
  };
  // Every manifest write of a resume passes here, so a caller needs no interrupt check before its
  // write. `halt` runs before each rename and refuses the write by its throw. A caller that holds the
  // batch lock passes its own `write`.
  const writeManifest = (
    updater,
    options = {},
    write = (next, merged) => updateManifestReturning(runsRoot, id, next, merged),
  ) => write(updater, { ...options, beforeRename: halt, written: landed });
  // An unowned interrupted resume returns its cancel result over an error, a held lock included.
  run.canceledResult = (err) => {
    if (!unownedInterrupt()) return null;
    if (err !== halted) {
      logWarn(`batch ${id}: the interrupt replaces this error: ${err?.message ?? err}`);
    }
    return unownedResult();
  };
  // Finalizes the run. An unowned interrupt during the finalization replaces the outcome with the
  // unowned result, so a later write of a peer does not reach it.
  const finalize = async () => {
    const outcome = await finalizeBatch();
    return unownedInterrupt() ? unownedResult() : outcome;
  };

  if (prepared.resume) {
    manifest = await readManifest(runsRoot, id);
    if (manifest === null) throw Object.assign(new Error(`No batch ${id}.`), { usage: true });
    validateManifestRateLimits();
    start = false;
    terminalAtStart = manifest.status === "completed" || manifest.status === "failed";
    const itemsByKey = new Map((manifest.items ?? []).map((item) => [item.key, item]));
    for (const issue of manifest.issues) {
      let loop = await readLoop(runsRoot, id, issue);
      if (loop === null && itemsByKey.has(issue)) {
        loop = queuedLoop(paths, id, itemsByKey.get(issue), prepared.maxSteps);
      }
      loops.set(issue, loop);
    }
    await deps.beforeResumeLease?.(runsRoot, id);
    const pending = manifest.issues.some((issue) => resumeActsOn(loops.get(issue)));
    if (!pending) {
      return guardResumeWrite(finalize);
    }
    const actionable = [];
    // The loops that a recorded `abandon` or `skip` answer ends with no child. An answer file is
    // created once, so it cannot change while the resume runs.
    const endsByAnswer = new Set();
    for (const issue of manifest.issues) {
      const loop = loops.get(issue);
      if (loop.status === "needs-owner") {
        if (typeof loop.decision !== "string") {
          actionable.push(issue);
          continue;
        }
        const decision = await readDecision(runsRoot, id, loop.decision);
        if (decision === null || !decision.ok) continue;
        const options = decision.decision.options.map((option) => option.key);
        const answer = await readAnswer(runsRoot, id, loop.decision, options, loop.issue);
        if (answer !== null) actionable.push(issue);
        if (answer?.ok && answer.answer.option !== "resume") endsByAnswer.add(loop);
      } else if (loop.status === "waiting") {
        actionable.push(issue);
      } else if (resumeActsOn(loop)) {
        actionable.push(issue);
      }
    }
    if (actionable.length === 0) {
      const outcome = await guardResumeWrite(async () => {
        for (const issue of manifest.issues) {
          const loop = loops.get(issue);
          if (loop.status !== "needs-owner") continue;
          const lockFile = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
          halt();
          const release = await tryStateLock(lockFile, {
            label: "Batch loop",
            noun: "batch loop",
            createParent: false,
          });
          if (release === null) lockSkipped.add(issue);
          else await release();
        }
        if (lockSkipped.size !== 0) return null;
        if (manifest.status !== "waiting") {
          manifest = (
            await writeManifest((value) => ({ ...value, status: "waiting", pauseReason: null }), {
              createParent: false,
            })
          ).manifest;
        }
        return finalize();
      });
      if (outcome !== null) return outcome;
    }
    // Each open loop that can still launch a child needs the permission. A succeeded loop holds
    // cleanup work only, and an unanswered decision can still launch.
    const launchable = [...loops.values()].filter(
      (loop) => resumeActsOn(loop) && loop.status !== "succeeded" && !endsByAnswer.has(loop),
    );
    if (await checkPushPermission(launchable)) return interruptBeforeWrite([...loops.values()]);
    await run.createLease(controller.signal);
    // A pass whose only work is a setup retry writes no manifest until the retry takes its claim.
    // A blocked retry then leaves the failed batch exactly as it was, and a started retry marks the
    // batch running before it runs setup
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    const onlySetupRetries =
      actionable.length > 0 && actionable.every((issue) => isSetupRetry(loops.get(issue)));
    halt();
    if (!onlySetupRetries) await setBatchRunning();
    halt();
  } else {
    const freezeItems = deps.freezeItems ?? freezePullRequestItems;
    const startItems = preparedItems(prepared);
    const reserveAdr = deps.reserveAdrNumbers ?? reserveAdrNumbers;
    if (await checkPushPermission(startItems)) return interruptBeforeWrite([]);
    // A cancel keeps the interrupt result instead of a usage refusal, so SIGINT during the
    // reservation still exits 130 before any state write.
    let reserved;
    try {
      reserved = await reserveAdr({
        repo: prepared.repo,
        base: prepared.base,
        items: startItems,
        skipAdr: prepared.skipAdr ?? [],
        gh,
        signal: controller.signal,
        ...(deps.gitRun === undefined ? {} : { gitRun: deps.gitRun }),
      });
    } catch (err) {
      if (!interrupted && err?.name !== "AbortError" && err?.isCanceled !== true) throw err;
      return interruptBeforeWrite([]);
    }
    const numberedItems = startItems.map((item) =>
      reserved.has(item.key) ? { ...item, adrNumber: reserved.get(item.key) } : item,
    );
    const frozenItems = await freezeItems(numberedItems, {
      gh,
      repo: prepared.repo,
    });
    const items = [];
    const skipped = [];
    const startPlanTree = deps.planPrWorkTree ?? planPrWorkTree;
    for (const item of frozenItems) {
      if (interrupted) break;
      const eligibility = await preflightItemEligibility({
        item,
        gh,
        repo: prepared.repo,
        batchId: id,
      });
      if (!eligibility.ok) {
        if (unverifiedAfterInterrupt(interrupted, eligibility)) break;
        skipped.push(skippedLoop(paths, id, item, prepared.maxSteps, eligibility));
        continue;
      }
      if (item.kind === "pr") {
        try {
          await startPlanTree({
            repo: prepared.repo,
            branch: item.headRefName ?? `pr-${item.number}`,
            head: item.head,
            number: item.number,
          });
        } catch (err) {
          if (!PR_BRANCH_REFUSALS.has(err?.code)) {
            // The interrupt result replaces the plan error (ADR 0424).
            if (interrupted) break;
            throw err;
          }
          skipped.push(
            skippedLoop(paths, id, item, prepared.maxSteps, {
              reason: err.code,
              evidence: err.message,
            }),
          );
          continue;
        }
      }
      items.push(item);
    }
    const preflightSettings = {
      trialMerge: prepared.trialMerge === true,
      trialMergeAll: prepared.trialMergeAll === true,
    };
    if (interrupted) {
      return interruptBeforeWrite(skipped);
    }
    if (items.length === 0) {
      progress(`batch ${id}: every item was refused before any state write`);
      const trialMergeNotRun = trialMergeNotRunOf({
        settings: preflightSettings,
        status: "completed",
      });
      return {
        exitCode: 0,
        summary: {
          batchId: id,
          status: "completed",
          ...(trialMergeNotRun === null ? {} : { trialMergeNotRun }),
          loops: skipped.map((loop) => loopEntry(loop)),
        },
      };
    }
    const keys = items.map((item) => item.key);
    manifest = {
      id,
      repo: prepared.repo,
      repoKey: prepared.repoKey,
      createdAt: new Date().toISOString(),
      base: prepared.base,
      workTreeRoot: prepared.workTreeRoot,
      issues: keys,
      items: frozenItems,
      skipped,
      status: "running",
      completionNotified: false,
      settings: {
        loops: prepared.loops,
        maxSteps: prepared.maxSteps,
        taskTemplate: prepared.taskTemplate,
        requireSpecification: prepared.requireSpecification === true,
        trialMerge: prepared.trialMerge === true,
        ...(prepared.trialMergeAll === true ? { trialMergeAll: true } : {}),
        setupCmd: prepared.setupCmd,
        setupTimeout: prepared.setupTimeout,
        testCmd: prepared.testCmd,
        testCmdTimeout: prepared.testCmdTimeout,
        timeout: prepared.timeout,
        reviewerSandbox: prepared.reviewerSandbox,
        reportFormat: prepared.reportFormat,
        workerNoShell: prepared.workerNoShell === true,
        workerNoBrowser: prepared.workerNoBrowser === true,
        ...(prepared.isolateRoles?.length > 0 ? { isolateRoles: prepared.isolateRoles } : {}),
        noCopyLocalFiles: prepared.noCopyLocalFiles === true,
        // Stored only when the operator named the flag (ADR 0414).
        ...(prepared.contextLimitTokens == null
          ? {}
          : { contextLimitTokens: prepared.contextLimitTokens }),
        roles: prepared.roles,
        ...(prepared.fallbackReviewer === null || prepared.fallbackReviewer === undefined
          ? {}
          : { fallbackReviewer: prepared.fallbackReviewer }),
        ...(prepared.fallbackWorkerModel === null || prepared.fallbackWorkerModel === undefined
          ? {}
          : { fallbackWorkerModel: prepared.fallbackWorkerModel }),
      },
    };
    for (const item of items) loops.set(item.key, queuedLoop(paths, id, item, prepared.maxSteps));
    const storedLoops = [...loops.values()].filter((loop) => loop.kind !== "pr");
    await createBatchStore(runsRoot, manifest, storedLoops);
    await run.createLease(controller.signal);
    progress(`batch ${id} started (${items.length} item(s), ${prepared.loops} loop(s))`);
  }

  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const clock = { now: deps.now ?? (() => performance.now()), sleep: deps.sleep ?? defaultSleep };

  // A loop end of a running attempt reads its transcript once for the report and stores the report
  // in the same checkpoint write as the status change. The report adds no store write. A caller that
  // already read the transcript passes the read result in `transcript`, so the end adds no second
  // read. A terminal write of a loop with no running attempt builds no report, and the shared loop
  // transition clears the stored report on every write that ends no attempt
  // (adr/0251-keep-the-stored-batch-loop-report-attached-to-the-attempt-that-produced-it.md).
  const changeLoop = async (
    issue,
    patch,
    { transcript, skipReport = false, preserveStopped = false, beforeWrite = null } = {},
  ) => {
    let nextPatch = patch;
    if (
      !skipReport &&
      patch?.status !== undefined &&
      loopEnded(patch.status) &&
      patch.report === undefined
    ) {
      const current = loops.get(issue) ?? (await readLoop(runsRoot, id, issue));
      if (current.status === "running") {
        const options = {
          attempts: current.attempts,
          reviewOnly: current.mode === "review-only",
        };
        nextPatch = {
          ...patch,
          report:
            transcript === undefined
              ? await readLoopReport(current.transcript, options)
              : loopReportFromRead(transcript, options),
        };
      }
    }
    let next;
    const changed = await updateLoop(
      runsRoot,
      id,
      issue,
      (current) => {
        if (preserveStopped && current.status === "stopped") {
          next = current;
          return undefined;
        }
        next = { ...current, ...nextPatch };
        return next;
      },
      { initial: loops.get(issue) ?? null, beforeWrite },
    );
    loops.set(issue, storedValue(next));
    return changed;
  };

  // The reason that this batch does not own the claim of the loop, or null. It is one read-only
  // claim read, with no retry or lock (ADR 0299 decision 6). The supervisor runs under the item
  // ownership lock, so a parsed claim with this batch id is ours even when a restart left the
  // recorded writer pid dead. The launch path uses the same batch-id ownership rule for a kept
  // claim.
  const keptEditsClaimReason = async (issue) => {
    let claim;
    try {
      claim = await readClaim(runsRoot, prepared.repoKey, issue);
    } catch (err) {
      return `the claim could not be read: ${err.message}`;
    }
    if (!claim.exists) return "the claim is not held by this batch";
    if (!claim.parsed) return "the claim could not be read";
    if (claim.record?.batchId !== id) return "the claim is held by another batch";
    return null;
  };

  // A hard kill can leave the agent CLI alive. A held session or failed check records
  // `needs-owner` before spawn unless a stop or cancel takes precedence. The held-session outcome
  // requests no claim release. This check runs before the attempt (ADR 0370, ADR 0371).
  const heldSessionStop = async (roles) => {
    if (roles === undefined || roles === null) {
      return {
        reason: "the held session check could not run",
        evidence: "the transcript could not be read",
      };
    }
    try {
      await refuseHeldSessions(roles, {
        readProcessCommands: deps.readProcessCommands,
        failOnReadFailure: true,
        flag: "batch resume",
      });
      return null;
    } catch (err) {
      const reason =
        err.heldPid === undefined
          ? "the held session check could not run"
          : `process ${err.heldPid} holds a role session of this loop`;
      return { reason, evidence: redactAndClean(err.message) };
    }
  };

  // Keeps the uncommitted edits of a refused worker turn for the fallback launch. It writes only
  // when the checkpoint does not hold the flag for the current task (ADR 0299).
  const keepWorkerRefusalEdits = async (issue, loop) => {
    // A task replacement keeps the ADR 0229 behavior for its kept edits, not this exception.
    if (loop.taskReplacementStopped === true) return loop;
    const digest = taskIdentityDigest(loop);
    const recorded = loop.workerRefusalTaskDigest ?? null;
    // The refused attempt must carry a recorded digest of the task it ran, and that task must
    // still be the current one. A missing digest or identity fails closed.
    if (recorded === null || digest === null || recorded !== digest) {
      if (loop.workerRefusalEditsKept === true) {
        await changeLoop(issue, { workerRefusalEditsKept: false }, { preserveStopped: true });
        return { ...loop, workerRefusalEditsKept: false };
      }
      return loop;
    }
    if (loop.workerRefusalEditsKept === true) return loop;
    await changeLoop(issue, { workerRefusalEditsKept: true }, { preserveStopped: true });
    return { ...loop, workerRefusalEditsKept: true };
  };

  // Owner controls read one exclusive request file per item. A running child is stopped through
  // its own handle, so the other loops keep running. A loop this process does not own is left to
  // its owning resume, and a request for a loop with no live child is applied here.
  const loopForControl = async (issue) => {
    let loop = loops.get(issue) ?? (await readLoop(runsRoot, id, issue));
    if (loop === null) {
      const item = (manifest.items ?? []).find((entry) => entry.key === issue);
      if (item === undefined) return null;
      loop = queuedLoop(paths, id, item, prepared.maxSteps);
      loops.set(issue, loop);
    }
    return loop;
  };

  const applyStopRequest = async (
    issue,
    request,
    patch = {},
    { transcript, preserveStopped = false } = {},
  ) => {
    await applyStopControl({
      runsRoot,
      manifest,
      item: issue,
      request,
      changeLoop: (item, next, options) =>
        changeLoop(item, next, {
          ...options,
          preserveStopped,
          // Runs under the batch lock, and only when this stop is the one that is stored.
          beforeWrite: async () => {
            stoppedHere.add(issue);
          },
        }),
      initial: loops.get(issue) ?? null,
      patch,
      transcript,
      ...(preserveStopped
        ? { release: (root, key, item) => releaseOwnClaim(root, key, item, id) }
        : {}),
    });
    waiting.delete(issue);
    pendingDecisions.delete(issue);
    remaining.delete(issue);
    slots.delete(issue);
    progress(`${itemLabel(issue)}: stopped (${request.reason ?? "stopped by owner"})`);
  };

  const applyTaskRequest = async (
    issue,
    request,
    { relaunch = false, patch = {}, preserveStopped = false } = {},
  ) => {
    const stopKept = () => loops.get(issue)?.status === "stopped";
    await applyTaskControl({
      runsRoot,
      manifest,
      item: issue,
      request,
      changeLoop,
      initial: loops.get(issue) ?? null,
      relaunch,
      patch,
      stopKept: preserveStopped ? stopKept : null,
      writeManifest,
    });
    if (preserveStopped && stopKept()) {
      waiting.delete(issue);
      pendingDecisions.delete(issue);
      remaining.delete(issue);
      slots.delete(issue);
      logWarn(`control request for item ${issue}: the loop is already stopped`);
      return;
    }
    if (relaunch && !interrupted && !hard) {
      waiting.delete(issue);
      pendingDecisions.delete(issue);
      requeueReplacement(issue);
    }
    progress(`${itemLabel(issue)}: task replaced (${request.source.kind})`);
  };

  // A control request that no settlement applies. The write that clears the recorded child also
  // stores the pull request of its attempt.
  const applyUnsettledRequest = async (issue, loop, request, relaunch) => {
    const ended =
      loop.pid == null ? null : endedPullRequest(loop, await readLoopTranscript(loop.transcript));
    if (request.kind === "stop") {
      // Only a loop with no recorded child for the current attempt stores no report.
      const patch = ended === null ? { report: null } : resumedPullRequest(loop, ended);
      await applyStopRequest(issue, request, patch, { preserveStopped: true });
    } else {
      await applyTaskRequest(issue, request, {
        relaunch,
        patch: ended ?? {},
        preserveStopped: true,
      });
    }
  };

  const startControlIntent = (issue, request, child) => {
    controlIntent.set(issue, request);
    progress(
      `${itemLabel(issue)}: ${request.kind === "stop" ? "stop" : "task replacement"} requested; stopping only this loop`,
    );
    child.kill?.("SIGINT");
    const timer = setTimeout(() => {
      if (controlIntent.get(issue) === request && children.has(issue)) child.hardKill?.();
    }, INTERRUPT_WAIT_MS);
    timer.unref?.();
  };

  // Whether another live process holds the per-loop ownership lock. A request for such a loop
  // stays for that owner; this process must not consume it or write its claim and checkpoint.
  const loopLockHeldElsewhere = async (issue) => {
    const lockFile = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
    const owner = await readLockOwner(lockFile);
    if (owner === null) return await lockHeld(lockFile);
    if (owner.pid === process.pid && ownLoopLockNonces.has(owner.nonce)) return false;
    return ownerAlive(owner);
  };

  // Releases the ownership lock that this supervisor holds for a launched loop, after settlement.
  const releaseLoopLock = async (issue) => {
    const release = loopLocks.get(issue);
    if (release === undefined) return;
    // Keep the tracking entry and nonce until the lock file is gone, so a retry can still find it.
    await removeWithRetry(() => deps.unlinkLoopLock?.(release) ?? release());
    loopLocks.delete(issue);
    ownLoopLockNonces.delete(release.nonce);
    enqueueIfClean(issue);
  };

  // Reaps dead-owner locks before a batch reads as completed. A live or unremovable lock keeps the
  // batch unfinished so a fresh resume cannot report success over recoverable state.
  async function inspectResidualLoopLocks() {
    for (const issue of manifest.issues) {
      const file = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
      const owner = await readLockOwner(file);
      if (owner === null) {
        if (!(await lockHeld(file))) continue;
        return `the ownership lock of item ${issue} is unreadable`;
      }
      if (await ownerAlive(owner)) {
        return `the ownership lock of item ${issue} is held by a live process`;
      }
      await deps.beforeResidualLockReap?.(file, issue);
      halt();
      const acquireResidualLock =
        deps.acquireResidualLock ??
        ((lockFile) =>
          tryStateLock(lockFile, {
            label: "Batch loop",
            noun: "batch loop",
            createParent: false,
          }));
      let release;
      try {
        // Retry only transient unlink failures of the guarded stale-lock removal. A live owner
        // makes tryStateLock return null, which is never retried or removed.
        release = await removeWithRetry(() => acquireResidualLock(file));
      } catch (err) {
        if (err?.code === "ENOENT") throw err;
        return `the ownership lock of item ${issue} cannot be acquired: ${err?.message ?? err}`;
      }
      if (release === null) {
        return `the ownership lock of item ${issue} is held by a live process`;
      }
      try {
        const removed = await removeWithRetry(
          () =>
            deps.releaseOwnedLock?.(file, release.nonce, { label: "Batch loop" }) ??
            releaseOwnedLock(file, release.nonce, { label: "Batch loop" }),
        );
        if (removed === false) {
          return `the ownership lock of item ${issue} is held by a live process`;
        }
      } catch (err) {
        return `the ownership lock of item ${issue} cannot be removed: ${err?.message ?? err}`;
      }
    }
    return null;
  }

  // A terminal item's leftover control file is removed before the batch reads as completed.
  async function inspectResidualControlFiles() {
    for (const issue of manifest.issues) {
      const loop = loops.get(issue) ?? (await readLoop(runsRoot, id, issue));
      if (!terminal(loop?.status)) continue;
      const file = paths.control(id, issue);
      try {
        await stat(file);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        return `the control file of item ${issue} is unreadable`;
      }
      try {
        await removeControl({ paths, batchId: id, item: issue });
      } catch (err) {
        return `the control file of item ${issue} cannot be removed: ${err?.message ?? err}`;
      }
    }
    return null;
  }

  // Retries cleanup that a transient Windows sharing violation left behind.
  const retryPendingCleanup = async () => {
    for (const issue of pendingControlCleanup) {
      try {
        await removeControl({ paths, batchId: id, item: issue });
        pendingControlCleanup.delete(issue);
        enqueueIfClean(issue);
      } catch (err) {
        logWarn(`${itemLabel(issue)}: the control-file cleanup failed: ${err?.message ?? err}`);
      }
    }
    for (const issue of pendingRequeue) {
      if (children.has(issue) || active.has(issue) || !loopLocks.has(issue)) continue;
      try {
        await releaseLoopLock(issue);
      } catch (err) {
        logWarn(`${itemLabel(issue)}: the ownership lock cleanup failed: ${err?.message ?? err}`);
      }
    }
  };

  // A throw releases every lock whose child is no longer live, so the next resume can own it.
  run.releaseLocks = async () => {
    for (const issue of loopLocks.keys()) {
      if (children.has(issue) || active.has(issue)) continue;
      try {
        await releaseLoopLock(issue);
      } catch (err) {
        // A persistent sharing failure keeps the lock and the pending requeue for a later resume.
        logWarn(`${itemLabel(issue)}: the ownership lock cleanup failed: ${err?.message ?? err}`);
      }
    }
  };

  // A stop or set-task that a command applied directly leaves no request file behind. This pass
  // drops a loop that is now stopped on disk from the in-memory queue and waits.
  const retireStoppedLoops = async () => {
    for (const issue of new Set([...waiting, ...pendingDecisions, ...remaining])) {
      if (children.has(issue) || controlIntent.has(issue)) continue;
      const current = await readLoop(runsRoot, id, issue);
      if (current === null) continue;
      loops.set(issue, current);
      if (current.status !== "stopped") continue;
      waiting.delete(issue);
      pendingDecisions.delete(issue);
      remaining.delete(issue);
      slots.delete(issue);
    }
  };

  let controlsRunning = false;
  const processControlRequests = async () => {
    if (controlsRunning || interrupted || hard) return;
    controlsRunning = true;
    try {
      await retryPendingCleanup();
      await retireStoppedLoops();
      const requests = await listControlRequests({ paths, batchId: id });
      for (const request of requests) {
        if (interrupted || hard) break;
        const issue = request.item;
        if (
          controlIntent.has(issue) ||
          controlSettling.has(issue) ||
          pendingControlCleanup.has(issue)
        ) {
          continue;
        }
        if (!manifest.issues.includes(issue)) {
          logWarn(`control request for item ${issue}: the item is not in this batch`);
          await removeControl({ paths, batchId: id, item: issue });
          continue;
        }
        const loop = await loopForControl(issue);
        if (loop === null) {
          await removeControl({ paths, batchId: id, item: issue });
          continue;
        }
        const child = children.get(issue);
        if (child !== undefined) {
          startControlIntent(issue, request, child);
          continue;
        }
        if (await loopLockHeldElsewhere(issue)) {
          progress(`${itemLabel(issue)}: ${request.kind} waits for the owning resume lock`);
          continue;
        }
        const live =
          loop.pid != null && (await ownerAlive({ pid: loop.pid, startTime: loop.startTime }));
        if (live) {
          progress(`${itemLabel(issue)}: ${request.kind} waits for the owning resume`);
          continue;
        }
        if (terminal(loop.status)) {
          if (request.kind === "stop" && loop.status === "stopped") {
            await removeControl({ paths, batchId: id, item: issue });
            continue;
          }
          logWarn(`control request for item ${issue}: the loop is already ${loop.status}`);
          await removeControl({ paths, batchId: id, item: issue });
          continue;
        }
        try {
          const relaunch = loop.status === "running" || launching.has(issue);
          await applyUnsettledRequest(issue, loop, request, relaunch);
        } catch (err) {
          if (err === halted) throw err;
          logWarn(
            `control request for item ${issue}: ${err?.message ?? err}. The request stays pending`,
          );
          continue;
        }
        if (launching.has(issue)) controlApplied.add(issue);
        try {
          await removeControl({ paths, batchId: id, item: issue });
        } catch (err) {
          logWarn(`${itemLabel(issue)}: the control-file cleanup failed: ${err?.message ?? err}`);
          pendingControlCleanup.add(issue);
          if (!terminal(loops.get(issue)?.status)) pendingRequeue.add(issue);
          remaining.delete(issue);
          continue;
        }
      }
    } finally {
      controlsRunning = false;
    }
  };

  // Applies every pending control now and reports whether this issue's launch must stop. A stopped
  // checkpoint, a stop request, or a set-task that requeued the loop all end the current launch.
  // The value "peer-stop" names a stop that another process stored and that this supervisor did
  // not apply.
  const flushControl = async (issue, { controlsOnly = false } = {}) => {
    await processControlRequests();
    if (!controlsOnly && (interrupted || hard)) return true;
    const current = await readLoop(runsRoot, id, issue);
    if (current !== null) loops.set(issue, current);
    const applied =
      controlApplied.delete(issue) || pendingControlCleanup.has(issue) || pendingRequeue.has(issue);
    const stopped = current?.status === "stopped";
    if (stopped && !stoppedHere.has(issue)) return "peer-stop";
    return applied || stopped;
  };

  const createWorkTree = deps.createWorkTree ?? createLoopWorkTree;
  const createPullRequestWorkTree =
    deps.createPrWorkTree ?? deps.createWorkTree ?? createPrWorkTree;
  const planTree = deps.planPrWorkTree ?? planPrWorkTree;
  const reconcile = deps.reconcileLoop ?? reconcileLoop;
  const git = deps.git ?? gitRead;
  const workTreeCleanAndPushed = deps.workTreeCleanAndPushed ?? isWorkTreeCleanAndPushed;
  const cleanupWorkTree = deps.cleanupLoop ?? cleanupLoop;
  const probeStartTime = deps.processStartTime ?? processStartTime;
  const verifyRecordedWorkTree = async (loop) => {
    const workTree = loop.workTree;
    if (!workTree?.path) return "the recorded work tree is missing";
    const identity = await pathIdentity(workTree.path);
    if (identity === null || !identityEqual(identity, workTree)) {
      return "the recorded work tree identity changed";
    }
    if ((await canonicalPath(workTree.path)) !== workTree.canonicalPath) {
      return "the recorded work tree identity changed";
    }
    const reads = await readWorkTreeGitState(workTree.path, { runner: git });
    const [key, recorded, difference] =
      workTree.detached === true
        ? ["head", workTree.head, "the recorded head is not checked out"]
        : ["branch", workTree.branch, "the recorded branch is not checked out"];
    const read = reads[key];
    if (isFailedRead(read)) {
      return (await isUnbornHeadRead(read, workTree.path, { runner: git }))
        ? difference
        : workTreeReadFailure(WORK_TREE_READ_ARGS[key], read);
    }
    return read.stdout === recorded ? null : difference;
  };

  const verifyWorkTree = deps.verifyWorkTree ?? verifyRecordedWorkTree;

  const { markNeedsOwner: recordNeedsOwner, applyDecisionAnswer } = createOwnerDecisions({
    runsRoot,
    batchId: id,
    base: prepared.base,
    pending: pendingDecisions,
    changeLoop,
    notify: sendNotification,
    loopOf: (issue) => loops.get(issue),
    releaseOwnClaim: (issue) => releaseOwnClaim(runsRoot, prepared.repoKey, issue, id),
  });

  // A retried loop that ends needs-owner resets a terminal status and bumps the completion epoch
  // in the same batch lock as the decision checkpoint. A stored stop that wins the checkpoint
  // write leaves the manifest unchanged
  // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
  const markNeedsOwner = async (issue, reason, options) => {
    return recordNeedsOwner(issue, reason, {
      ...options,
      beforeWrite: retryCompletionReset(issue, { clearReport: false }),
    });
  };

  const markPrHeadUnresolved = async (
    issue,
    loop,
    { pr, prUndeclared, stepsUsed, remainingSteps, transcript, preserveStopped = false },
  ) => {
    const options = {
      attempts: loop.attempts,
      reviewOnly: loop.mode === "review-only",
    };
    const report =
      transcript === undefined
        ? await readLoopReport(loop.transcript, options)
        : loopReportFromRead(transcript, options);
    const recorded = pr ?? prUndeclared ?? null;
    return markNeedsOwner(issue, "pr-head-unresolved", {
      evidence:
        recorded === null ? "the transcript records no pull request" : `pull request ${recorded}`,
      extra: {
        pr,
        prUndeclared: prUndeclared ?? null,
        stepsUsed,
        remainingSteps,
        pid: null,
        startTime: null,
        report,
      },
      preserveStopped,
    });
  };

  // The fallback reservation belongs to the attempt task (ADR 0381).
  const fallbackReservation = (loop) => `${taskIdentityDigest(loop) ?? ""}:${loop.attempts ?? 0}`;
  // The fallback reviewer for one aborted loop, or null. Only the stored refusal class of the last
  // reviewer turn selects it, and one task uses its fallback once.
  const refusalFallbackFor = (issue, loop, transcript) => {
    if (prepared.fallbackReviewer === null || prepared.fallbackReviewer === undefined) return null;
    if (loop.fallbackUsed === true) return null;
    if (fallbackLaunched.get(issue) === fallbackReservation(loop)) return null;
    return reviewerRefusalFromData(transcript.ok ? transcript.data : null) === "provider-safety"
      ? prepared.fallbackReviewer
      : null;
  };

  // The clean-and-pushed gate of a main work tree change stop. A failed or timed-out read answers
  // false, so only a proven clean work tree with a pushed head offers the owner decision.
  const workTreeReadyForOwnerDecision = (loop) =>
    workTreeCleanAndPushed(loop.workTree, prepared.repo, { runner: git });

  // Whether the applied answer of the loop answers the main work tree change decision itself. A
  // kept continuation also counts, and the gate always runs.
  const answeredMainWorkTreeChange = async (loop) => {
    if (loop.decisionAnswer !== "resume" || typeof loop.decision !== "string") return false;
    const read = await readDecision(runsRoot, id, loop.decision);
    return read !== null && read.ok && read.decision.reason === MAIN_WORK_TREE_CHANGED_REASON;
  };

  // Whether the applied answer of the loop resumes a worker-rate-limited stop.
  const answeredWorkerRateLimited = async (loop) => {
    if (loop.decisionAnswer !== "resume" || typeof loop.decision !== "string") return false;
    const read = await readDecision(runsRoot, id, loop.decision);
    return (
      read !== null &&
      read.ok &&
      read.decision.reason === "worker-rate-limited" &&
      read.decision.attempt === loop.attempts &&
      read.decision.taskDigest === taskIdentityDigest(loop)
    );
  };

  // The one stop of an aborted loop whose last worker turn reported a changed main work tree. It
  // records the owner decision only for a work tree that passed the gate, with the report of the
  // finished attempt, and returns whether it recorded that state. Every other aborted loop keeps
  // its failed reason.
  const recordMainWorkTreeChangeStop = async (
    issue,
    loop,
    {
      stepsUsed,
      remainingSteps,
      changed,
      ready,
      accounted,
      transcript,
      pr,
      prUndeclared,
      preserveStopped = false,
    },
  ) => {
    // The transcript must account for the checkpoint attempt, so an abort that a later attempt
    // outlived never offers the decision again. `accounted` is the attempt accounting of
    // `stepsFromRead` for this loop
    // (adr/0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md).
    if (!changed || changed.length === 0 || ready !== true || accounted !== true) return false;
    const options = {
      attempts: loop.attempts,
      reviewOnly: loop.mode === "review-only",
    };
    const report =
      transcript === undefined
        ? await readLoopReport(loop.transcript, options)
        : loopReportFromRead(transcript, options);
    await markNeedsOwner(issue, MAIN_WORK_TREE_CHANGED_REASON, {
      evidence: `the main work tree changed during the last worker turn: ${changed.join(", ")}`,
      extra: {
        stepsUsed,
        remainingSteps,
        pid: null,
        startTime: null,
        report,
        prUndeclared: recordedUndeclared(prUndeclared, loop),
        ...(pr === undefined ? {} : { pr }),
        ...(taskWasReplaced(loop)
          ? {
              stoppedContinuation: {
                taskDigest: taskIdentityDigest(loop),
                mainWorkTreeAnswered: false,
              },
            }
          : {}),
      },
      preserveStopped,
    });
    if (loops.get(issue)?.status !== "stopped") {
      progress(`${itemLabel(issue)}: needs-owner (${MAIN_WORK_TREE_CHANGED_REASON})`);
    }
    return true;
  };

  // Keeps a loop as interrupted. It starts no attempt and stays resumable (ADR 0405).
  const holdMainWorkTreeStop = async (
    issue,
    loop,
    { reason, stepsUsed, remainingSteps, changed, transcript, pr, prUndeclared, preserveStopped },
  ) => {
    await changeLoop(
      issue,
      {
        status: "interrupted",
        reason,
        stepsUsed,
        remainingSteps,
        pid: null,
        startTime: null,
        prUndeclared: recordedUndeclared(prUndeclared, loop),
        ...(pr === undefined ? {} : { pr }),
      },
      { transcript, preserveStopped },
    );
    if (loops.get(issue)?.status === "stopped") return;
    heldStops.add(issue);
    progress(`${itemLabel(issue)}: interrupted: ${reason}; changed: ${changed.join(", ")}`);
  };

  // The stored continuation acts only for the task that it was stored for (ADR 0371, ADR 0381).
  // A record without an attempt keeps the main task digest rule. A record with one matches its attempt.
  const storedContinuationOf = (loop) => {
    const stored = loop.stoppedContinuation ?? null;
    return stored !== null &&
      stored.taskDigest === taskIdentityDigest(loop) &&
      (stored.attempt === undefined || stored.attempt === loop.attempts)
      ? stored
      : null;
  };

  // Whether the owner answered the main work tree stop of the newest attempt (ADR 0246, ADR 0381).
  const answeredThisMainWorkTreeStop = async (loop) => {
    const stored = storedContinuationOf(loop);
    return (
      stored?.mainWorkTreeAnswered === true ||
      ((!taskWasReplaced(loop) || stored?.mainWorkTreeAnswered === false) &&
        (await answeredMainWorkTreeChange(loop)))
    );
  };

  /**
   * The one gate of a loop with a previous attempt, before a route settles, reconciles, or starts a
   * child (ADR 0405). It returns true when it recorded the loop state, so the route ends.
   * `live` marks the exit 1 of a child that this supervisor settled, whose stop keeps the ADR 0246
   * result. `ended` marks a failed child, whose undelivered result stays resumable. `recorded`
   * marks a caller that recorded the refused or rate-limited worker model.
   */
  const mainWorkTreeStopGate = async (
    issue,
    loop,
    { transcript: read, live = false, ended = false, recorded = false },
  ) => {
    const data = read.ok ? read.data : null;
    const pending = mainWorkTreeStopEvent(data) !== null;
    // The stopped result that no orchestrator action followed.
    const due = mainWorkTreeStopEvent(data, "action");
    // A transcript with no readable data holds no mark, so its route keeps its result.
    if (!pending && !(ended && due !== null)) return false;
    const steps = stepsFromRead(read, {
      checkpointSteps: loop.stepsUsed,
      attempts: loop.attempts,
    });
    // A transcript that cannot prove its step count proves no stop state.
    if (!steps.ok) {
      const options = { attempts: loop.attempts, reviewOnly: loop.mode === "review-only" };
      await markNeedsOwner(issue, "unverified-steps", {
        evidence: steps.reason,
        extra: {
          stepsUsed: loop.stepsUsed,
          remainingSteps: Math.max(0, prepared.maxSteps - loop.stepsUsed),
          pid: null,
          startTime: null,
          prUndeclared: loop.prUndeclared ?? null,
          ...(loop.status === "running" ? { report: loopReportFromRead(read, options) } : {}),
        },
        preserveStopped: true,
      });
      return true;
    }
    const stop = {
      stepsUsed: steps.steps,
      remainingSteps: Math.max(0, prepared.maxSteps - steps.steps),
      changed: pending ? mainWorkTreeChangedFromData(data, 1) : due.result.mainWorkTreeChanged,
      transcript: read,
      ...endedPullRequest(loop, read),
      preserveStopped: true,
    };
    if (!pending) {
      const reason = "main work tree change held: the stopped worker result is not delivered";
      await holdMainWorkTreeStop(issue, loop, { ...stop, reason });
      return true;
    }
    if (live) return false;
    const ready = await workTreeReadyForOwnerDecision(loop);
    if (ready && (await answeredThisMainWorkTreeStop(loop))) return false;
    if (!recorded) await recordLiveWorkerModelStop(loop, read, steps);
    if (!(await recordMainWorkTreeChangeStop(issue, loop, { ...stop, ready, accounted: true }))) {
      const reason =
        "main work tree change held: the loop work tree is not proven clean and pushed";
      await holdMainWorkTreeStop(issue, loop, { ...stop, reason });
    }
    return true;
  };

  const finishChild = async (issue, exitCode, { interrupted: wasInterrupted }) => {
    let loop = await readLoop(runsRoot, id, issue);
    const transcript = await readLoopTranscript(loop.transcript);
    const steps = stepsFromRead(transcript, {
      checkpointSteps: loop.stepsUsed,
      attempts: loop.attempts,
    });
    const stepsUsed = steps.ok ? steps.steps : loop.stepsUsed;
    const remainingSteps = Math.max(0, prepared.maxSteps - stepsUsed);
    await recordLiveWorkerModelStop(loop, transcript, steps);
    let declared = { declaredPr: loop.pr, prUndeclared: loop.prUndeclared ?? null };
    try {
      declared = pullRequestOf(loop, transcript);
    } catch (err) {
      await markNeedsOwner(
        issue,
        `the transcript declares an unreadable pull request: ${err.message}`,
        {
          evidence: err.message,
          extra: {
            stepsUsed,
            remainingSteps,
            pid: null,
            startTime: null,
            prUndeclared: declared.prUndeclared,
          },
        },
      );
      return;
    }
    const { declaredPr, prUndeclared } = declared;
    const common = { stepsUsed, remainingSteps, pid: null, startTime: null, prUndeclared };

    // The gate reads the transcript after an exit 1, an exit 130, or no proven exit (ADR 0405).
    if (
      [1, 130, null].includes(exitCode) &&
      (await mainWorkTreeStopGate(issue, loop, {
        transcript,
        live: !wasInterrupted && exitCode === 1,
        ended: !wasInterrupted && exitCode !== 130,
        recorded: true,
      }))
    ) {
      return;
    }

    if (wasInterrupted || exitCode === 130) {
      await changeLoop(
        issue,
        { ...common, status: "interrupted", reason: "interrupted", pr: declaredPr },
        { transcript },
      );
      progress(`${itemLabel(issue)}: interrupted`);
      return;
    }
    if (exitCode === 0) {
      const cleanup = await finishSuccess(issue, loop, {
        stepsUsed,
        remainingSteps,
        pr: declaredPr,
        prUndeclared,
        transcript,
      });
      progress(
        `${itemLabel(issue)}: succeeded${cleanup.removed ? " (work tree removed)" : ` (work tree not removed: ${cleanup.reason})`}`,
      );
      return;
    }
    if (exitCode === 4) {
      await markPrHeadUnresolved(issue, loop, { ...common, pr: declaredPr, transcript });
      progress(`${itemLabel(issue)}: needs-owner (pr-head-unresolved)`);
      return;
    }
    const abort = transcriptAbortFromData(transcript.ok ? transcript.data : null, exitCode ?? null);
    // Only a proven former abort lets the replaced task continue instead (ADR 0381).
    if (abort !== null && taskWasReplaced(loop)) {
      await continueLoop(issue, loop, { live: true });
      return;
    }
    if (abort) {
      const fallback = refusalFallbackFor(issue, loop, transcript);
      if (fallback !== null) {
        fallbackLaunched.set(issue, fallbackReservation(loop));
        const reviewer = fallback.model ? `${fallback.kind} (${fallback.model})` : fallback.kind;
        progress(
          `${itemLabel(issue)}: reviewer refusal; fallback reviewer ${reviewer} selected, continuation not yet admitted`,
        );
        await continueLoop(issue, loop, { fallbackReviewer: fallback, live: true });
        return;
      }
      const noRouteFallback = workerNoRouteFallback(
        transcript.ok ? transcript.data : null,
        exitCode ?? null,
      );
      if (noRouteFallback !== null) {
        progress(
          `${itemLabel(issue)}: worker no-route failure; fallback worker model ${noRouteFallback} selected, continuation not yet admitted`,
        );
        await continueLoop(issue, loop, { live: true });
        return;
      }
      if (workerRateLimitedResetAtFromData(transcript.ok ? transcript.data : null) !== null) {
        await continueLoop(issue, loop, { live: true });
        return;
      }
      const refusedWorkerModel = workerRefusedModelFromData(transcript.ok ? transcript.data : null);
      if (refusedWorkerModel !== null) {
        const configuredModel = configuredWorkerModelFromData(
          transcript.ok ? transcript.data : null,
        );
        const changed = mainWorkTreeChangedFromData(
          transcript.ok ? transcript.data : null,
          exitCode ?? null,
        );
        // Every runtime-data condition comes before the work tree and remote reads.
        const accounted = changed !== null && steps.ok;
        const ready = accounted ? await workTreeReadyForOwnerDecision(loop) : false;
        const workerFallback = workerFallbackFor(configuredModel);
        const step = await workerRefusalStep({
          changed,
          resumed: false,
          fallback: workerFallback,
          stop: () =>
            recordMainWorkTreeChangeStop(issue, loop, {
              stepsUsed,
              remainingSteps,
              changed,
              ready,
              accounted,
              transcript,
              pr: declaredPr,
              prUndeclared,
            }),
        });
        if (step === "stopped") return;
        if (step === "gate-refused") {
          // The ADR 0246 gate refused the stop, so keep its failed result and start no fallback.
          await finishFailure(issue, loop, "aborted", {
            stepsUsed,
            remainingSteps,
            transcript,
            detail: abortDetail(abort.reason),
            pr: declaredPr,
            prUndeclared,
          });
          return;
        }
        if (step === "fallback") {
          progress(
            `${itemLabel(issue)}: worker model refusal; fallback worker model ${workerFallback} selected, continuation not yet admitted`,
          );
          await continueLoop(issue, loop, { live: true });
          return;
        }
        const reason = workerModelRefusedReason(configuredModel);
        await finishFailure(issue, loop, reason, {
          stepsUsed,
          remainingSteps,
          transcript,
          detail: reason,
          pr: declaredPr,
          prUndeclared,
        });
        return;
      }
      const changed = mainWorkTreeChangedFromData(
        transcript.ok ? transcript.data : null,
        exitCode ?? null,
      );
      // Every runtime-data condition comes before the work tree and remote reads, so a loop that
      // fails one runs no read this stop adds.
      const accounted = changed !== null && steps.ok;
      const ready = accounted ? await workTreeReadyForOwnerDecision(loop) : false;
      const stopped = await recordMainWorkTreeChangeStop(issue, loop, {
        stepsUsed,
        remainingSteps,
        changed,
        ready,
        accounted,
        transcript,
        pr: declaredPr,
        prUndeclared,
      });
      if (stopped) return;
      await finishFailure(issue, loop, "aborted", {
        stepsUsed,
        remainingSteps,
        transcript,
        detail: abortDetail(abort.reason),
        pr: declaredPr,
        prUndeclared,
      });
      return;
    }
    await finishFailure(issue, loop, `exit-${exitCode ?? "unknown"}`, {
      stepsUsed,
      remainingSteps,
      transcript,
      detail: `exit ${exitCode ?? "unknown"}`,
      pr: declaredPr,
      prUndeclared,
    });
  };

  // Waits for one spawned child, releases its slot, and writes its checkpoint. A pending owner
  // control for this one loop is applied instead of the normal finish, so the other loops keep
  // running. The interruption flag is read after the child settles, so a stop that arrives during
  // the wait is recorded.
  const settleChild = async (issue, child, interruptedNow, isCurrent = () => true) => {
    const { exitCode } = await child.done;
    child.close?.();
    children.delete(issue);
    try {
      let intent = controlIntent.get(issue) ?? null;
      controlIntent.delete(issue);
      if (intent === null) {
        const read = await readControlRequest({ paths, batchId: id, item: issue });
        if (read !== null && read.ok) intent = read.request;
      }
      if (intent !== null && !interruptedNow()) {
        controlSettling.add(issue);
        try {
          const loop = await readLoop(runsRoot, id, issue);
          const transcript = loop === null ? null : await readLoopTranscript(loop.transcript);
          const steps =
            loop === null
              ? { ok: false }
              : stepsFromRead(transcript, {
                  checkpointSteps: loop.stepsUsed,
                  attempts: loop.attempts,
                });
          const stepsUsed = steps.ok ? steps.steps : (loop?.stepsUsed ?? 0);
          await recordLiveWorkerModelStop(loop, transcript, steps);
          // Each branch records the pull request of the ended attempt.
          const ended = loop === null ? {} : endedPullRequest(loop, transcript);
          const remainingSteps = Math.max(0, prepared.maxSteps - stepsUsed);
          const patch = { stepsUsed, remainingSteps, ...ended };
          if (intent.kind === "stop") {
            await applyStopRequest(issue, intent, patch, transcript === null ? {} : { transcript });
          } else if (!steps.ok) {
            await applyTaskRequest(issue, intent, { relaunch: false, patch: ended });
            const report =
              loop === null || transcript === null
                ? undefined
                : loopReportFromRead(transcript, {
                    attempts: loop.attempts,
                    reviewOnly: loop.mode === "review-only",
                  });
            await markNeedsOwner(issue, "unverified-steps", {
              evidence: steps.reason ?? "the step count is unreadable",
              extra: {
                stepsUsed: loop?.stepsUsed ?? 0,
                remainingSteps: patch.remainingSteps,
                pid: null,
                startTime: null,
                ...(report === undefined ? {} : { report }),
              },
            });
          } else if (
            patch.remainingSteps <= 0 &&
            (loop?.attempts ?? 0) > 0 &&
            // A pending stop reaches the owner first, through the relaunch (ADR 0405).
            mainWorkTreeStopEvent(transcript?.ok ? transcript.data : null) === null
          ) {
            // The failed checkpoint never appears beside a claim that the same stop just released.
            await releaseOwnClaim(runsRoot, prepared.repoKey, issue, id);
            await applyTaskRequest(issue, intent, {
              relaunch: false,
              patch: { ...patch, status: "failed", reason: "step-budget-exhausted" },
            });
          } else {
            settledReads.set(issue, transcript);
            await applyTaskRequest(issue, intent, { relaunch: true, patch });
            await deps.afterTaskReplacementQueued?.(issue);
          }
          try {
            await removeControl({ paths, batchId: id, item: issue });
          } catch (err) {
            if (!isTransientRemoveError(err)) throw err;
            pendingControlCleanup.add(issue);
          }
          try {
            await releaseLoopLock(issue);
          } catch (err) {
            if (!isTransientRemoveError(err)) throw err;
          }
          await notifyOwnerMergeOnly();
          return;
        } finally {
          controlSettling.delete(issue);
        }
      }
      await finishChild(issue, exitCode, { interrupted: interruptedNow() });
      // A fallback relaunch registers its own child, which keeps the loop lock until that child
      // settles. The settle promise of this child stays in `active` during its own finish.
      if (isCurrent() && !children.has(issue)) await releaseLoopLock(issue);
      await notifyOwnerMergeOnly();
    } finally {
      // A fallback relaunch keeps the loop's slot, so it never runs beside the next loop. Every
      // other finish releases the slot after its reconciliation. A newer settle chain owns the
      // slot even when the fallback child already settled while this chain was finishing.
      if (isCurrent() && !children.has(issue)) slots.delete(issue);
    }
  };

  const readLoopTranscript = (file) => readTranscript(file, deps.readTranscript);

  // The undeclared pull request that a finish writes. An explicit null, which a declaration gives,
  // clears the stored one; an omitted value keeps it (ADR 0131).
  const recordedUndeclared = (prUndeclared, loop) =>
    prUndeclared === undefined ? (loop.prUndeclared ?? null) : prUndeclared;

  // Writes the success checkpoint and runs the work-tree cleanup, which can remove the claim. It
  // then requests the release through `releaseOwnClaim`, unless the end of a launch owes that
  // request. With `preserveStopped`, a stored stop skips the checkpoint write, cleanup, and release
  // request. Returns the cleanup result so the caller can report it. `mergedPr` is the pull request
  // that a reconciliation read as merged.
  const finishSuccess = async (
    issue,
    loop,
    {
      stepsUsed,
      remainingSteps,
      pr,
      prUndeclared,
      mergedPr = null,
      transcript,
      preserveStopped = false,
    },
  ) => {
    const undeclared = recordedUndeclared(prUndeclared, loop);
    // A merged undeclared pull request stays undeclared (ADR 0328).
    const ownMerge = (pr ?? loop.pr) == null && mergedPr !== null && mergedPr === undeclared;
    const recordedPr = ownMerge ? null : (mergedPr ?? pr ?? loop.pr);
    const keptUndeclared = recordedPr == null ? undeclared : null;
    // The success checkpoint carries its report and the closing fact in one write, so the partial
    // marker never depends on a later read
    // (adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md). The delivery check reads
    // the declared pull request, else the undeclared one that a merge or the final attempt
    // vouches for (ADR 0328).
    const options = { attempts: loop.attempts, reviewOnly: loop.mode === "review-only" };
    const report =
      transcript === undefined
        ? await readLoopReport(loop.transcript, options)
        : loopReportFromRead(transcript, options);
    const finalPr = recordedPr ?? keptUndeclared;
    const vouched =
      recordedPr != null ||
      ownMerge ||
      lastAttemptVouches(transcript?.ok ? transcript.data : null, keptUndeclared);
    const closesIssue = isIssueLoop(loop)
      ? finalPr === null || !vouched
        ? null
        : await pullRequestClosesIssue({
            gh,
            repo: manifest.repo,
            issue,
            pr: finalPr,
            repository: repositoryIdentity,
          })
      : undefined;
    // A retried loop clears the batch completion state in the same batch lock as the success
    // checkpoint, with the manifest write first. A stored stop that wins the checkpoint write
    // changes no manifest (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    await changeLoop(
      issue,
      {
        status: "succeeded",
        reason: null,
        skipReason: null,
        stepsUsed,
        remainingSteps,
        pr: recordedPr,
        prUndeclared: keptUndeclared,
        pid: null,
        startTime: null,
        report,
        ...(closesIssue === undefined ? {} : { pullRequestClosesIssue: closesIssue }),
      },
      {
        transcript,
        preserveStopped,
        beforeWrite: retryCompletionReset(issue, { clearReport: Number.isInteger(finalPr) }),
      },
    );
    if (preserveStopped && loops.get(issue)?.status === "stopped") {
      return { removed: false, reason: "the loop is stopped" };
    }
    const updated = loops.get(issue);
    const cleanup = await cleanupWorkTree({ manifest, loop: updated, runsRoot, gh }).catch(
      (err) => ({
        removed: false,
        reason: err.message,
      }),
    );
    await changeLoop(issue, { cleanup });
    if (!launchEnds.has(issue)) {
      await releaseOwnClaim(runsRoot, prepared.repoKey, issue, id);
    }
    return cleanup;
  };

  // Writes the failed checkpoint. It then requests the claim release through `releaseOwnClaim`,
  // unless the end of a launch owes that request. With `preserveStopped`, a stored stop skips the
  // checkpoint write and release request. `pr` is left as stored unless `pr` names it.
  const finishFailure = async (
    issue,
    loop,
    reason,
    {
      stepsUsed,
      remainingSteps,
      transcript,
      detail = null,
      pr,
      prUndeclared,
      preserveStopped = false,
    },
  ) => {
    await changeLoop(
      issue,
      {
        status: "failed",
        reason,
        stepsUsed,
        remainingSteps,
        ...(pr === undefined ? {} : { pr }),
        prUndeclared: recordedUndeclared(prUndeclared, loop),
        pid: null,
        startTime: null,
      },
      { transcript, preserveStopped },
    );
    if (preserveStopped && loops.get(issue)?.status === "stopped") return;
    logError(`${itemLabel(issue)}: failed (${detail ?? reason})`);
    if (!launchEnds.has(issue)) {
      await releaseOwnClaim(runsRoot, prepared.repoKey, issue, id);
    }
  };

  // A held resume lock means another resume owns the loop. The sentinel keeps that apart from a
  // null result of `fn`.
  const LOCK_SKIPPED = Symbol("resume lock skipped");
  const withLoopLock = async (issue, fn) => {
    const lockFile = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
    halt();
    const release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    if (release === null) {
      lockSkipped.add(issue);
      return LOCK_SKIPPED;
    }
    try {
      return await fn();
    } finally {
      await release();
    }
  };

  const withLoopOwnership = async (issue, fn) => {
    const lockFile = join(paths.batchDir(id), "loops", `${loopSegment(issue)}.resume.lock`);
    // The settling chain of this supervisor can release its lock at any await of the
    // acquisition, so ownership is sampled before it as well as after. A busy result whose
    // holder was this supervisor's own lock at any point is transient and never a skip
    // (adr/0117-state-the-held-lock-paused-rule-and-its-precedence.md).
    const heldBefore = loopLocks.has(issue);
    const release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    if (release === null) {
      const heldAfter = loopLocks.has(issue);
      if (heldBefore || heldAfter) {
        if (heldAfter) {
          pendingRequeue.add(issue);
          progress(`${itemLabel(issue)}: the loop's own settle holds the lock; requeued`);
        } else {
          remaining.add(issue);
          progress(`${itemLabel(issue)}: the loop's own settle released the lock; requeued`);
        }
      } else {
        lockSkipped.add(issue);
        progress(`${itemLabel(issue)}: another resume owns the loop`);
      }
      return;
    }
    ownLoopLockNonces.add(release.nonce);
    try {
      await fn();
    } finally {
      // A launched child keeps the lock until its settlement. Every other path releases now.
      if (children.has(issue) || active.has(issue)) {
        loopLocks.set(issue, release);
      } else {
        ownLoopLockNonces.delete(release.nonce);
        await release();
        if (pendingRequeue.delete(issue)) remaining.add(issue);
      }
    }
  };

  // A pending-decision refresh takes the loop lock so a held lock reports paused.
  // A null result means another resume owns the loop and the caller keeps it pending.
  const withLoopResult = async (issue, fn) => {
    const result = await withLoopLock(issue, fn);
    return result === LOCK_SKIPPED ? null : result;
  };

  /**
   * Continues one loop from its transcript. It reads the transcript once, or takes the `checked`
   * read of the launch. The main work tree stop gate can end the route. It then applies the
   * exhaustion check, reconciles GitHub, and can launch with --continue-from. `childArguments`
   * selects the PR flags.
   */
  const continueLoop = async (
    issue,
    initial,
    { fallbackReviewer = null, live = false, checked = null } = {},
  ) => {
    let loop = initial;
    const storedForTask = storedContinuationOf(initial);
    const replaced = taskWasReplaced(initial);
    // A replaced task keeps its own owner answers, but no reviewer fallback of the former task.
    const storedContinuation =
      storedForTask !== null && replaced
        ? { ...storedForTask, reviewerFallback: false }
        : storedForTask;
    fallbackReviewer =
      fallbackReviewer ??
      (storedContinuation?.reviewerFallback === true ? (prepared.fallbackReviewer ?? null) : null);
    // A launch hands over the read that already passed its stop gate (ADR 0405).
    const transcript = checked ?? (await readLoopTranscript(loop.transcript));
    const transcriptData = transcript.ok ? transcript.data : null;
    const transcriptSelection = selectionFromTranscriptData(transcriptData, prepared);
    if ((!transcript.ok || transcript.data === null) && loop.attempts > 0) {
      const extra = { prUndeclared: loop.prUndeclared ?? null };
      // Only a running checkpoint ends an attempt here. Any other checkpoint keeps its stored
      // report, so an interrupted loop keeps the report of the attempt that ended.
      if (loop.status === "running") {
        extra.report = loopReportFromRead(transcript, {
          attempts: loop.attempts,
          reviewOnly: loop.mode === "review-only",
        });
      }
      await markNeedsOwner(issue, "unverified-steps", {
        evidence: "the transcript is missing",
        extra,
        preserveStopped: true,
      });
      return;
    }
    let declared;
    try {
      declared = pullRequestOf(loop, transcript);
    } catch (err) {
      await markNeedsOwner(
        issue,
        `the transcript declares an unreadable pull request: ${err.message}`,
        {
          evidence: err.message,
          extra: { prUndeclared: loop.prUndeclared ?? null },
          preserveStopped: true,
        },
      );
      return;
    }
    // Stored before any exit, so none drops an undeclared number. The store skips an unchanged
    // record.
    const ended = { pr: declared.declaredPr, prUndeclared: declared.prUndeclared };
    await changeLoop(issue, resumedPullRequest(loop, ended), { preserveStopped: true });
    if (loops.get(issue)?.status === "stopped") return;
    loop = { ...loop, ...ended };

    // The gate comes before the budget check, the reconciliation, and any attempt (ADR 0405).
    if (checked === null && (await mainWorkTreeStopGate(issue, loop, { transcript, live }))) return;
    // A resumed turn that failed before an orchestrator action still owes its stopped result.
    const delivering =
      mainWorkTreeStopEvent(transcriptData) === null &&
      mainWorkTreeStopEvent(transcriptData, "action") !== null;

    // A runtime stop ends its run aborted, also when its recorded exit says otherwise.
    const endedExit = transcript.ok
      ? transcriptExitFromData(transcript.data)
      : { ok: false, reason: transcript.reason };
    const recordedExit =
      mainWorkTreeStopEvent(transcriptData) === null
        ? endedExit
        : { ok: true, proven: true, exitCode: 1 };
    const steps = stepsFromRead(transcript, {
      checkpointSteps: loop.stepsUsed,
      attempts: loop.attempts,
    });
    const stepsUsed = steps.ok ? steps.steps : loop.stepsUsed;
    const remainingSteps = Math.max(0, prepared.maxSteps - stepsUsed);
    if (recordedExit.ok && recordedExit.proven && recordedExit.exitCode === 0) {
      await finishSuccess(issue, loop, {
        stepsUsed,
        remainingSteps,
        transcript,
        preserveStopped: true,
      });
      return;
    }
    if (
      recordedExit.ok &&
      recordedExit.proven &&
      recordedExit.exitCode === 4 &&
      loop.decisionAnswer !== "resume"
    ) {
      await markPrHeadUnresolved(issue, loop, {
        pr: loop.pr,
        prUndeclared: loop.prUndeclared,
        stepsUsed,
        remainingSteps,
        transcript,
        preserveStopped: true,
      });
      return;
    }
    let attemptWorkerFallback = null;
    // The fallback this loop selected, kept in memory only, so a launch can stop when another
    // loop refuses it before the final store read.
    let workerFallbackSelection = null;
    let workerReplacement = null;
    let workerRefusalFallback = false;
    let stoppedContinuation = null;
    let rateLimitAnswered = false;
    let rateLimitStop = null;
    if (
      !delivering &&
      recordedExit.ok &&
      recordedExit.proven &&
      [1, 2].includes(recordedExit.exitCode)
    ) {
      const abort =
        recordedExit.exitCode === 1
          ? transcriptAbortFromData(transcriptData, recordedExit.exitCode)
          : null;
      const replacedAbort = abort !== null && taskWasReplaced(loop);
      // A relaunch that this batch selected from the stored refusal can continue. A replaced task
      // uses no stored fallback (ADR 0381).
      const selectedReviewerFallback =
        !replacedAbort &&
        fallbackReviewer !== null &&
        abort !== null &&
        reviewerRefusalFromData(transcriptData) === "provider-safety";
      const accountedRefusal =
        abort === null ? null : accountedWorkerRefusal(loop, transcriptData, steps);
      const refusedWorkerModel =
        abort === null
          ? null
          : (accountedRefusal?.refusedWorkerModel ?? workerRefusedModelFromData(transcriptData));
      const transcriptSegments = transcript.ok ? transcriptSegmentCount(transcriptData) : null;
      // This path keeps the attempt-accounting guard of the refusal (ADR 0274 decision 8).
      const refusalAccounted = accountedRefusal !== null;
      const rateLimitedResetAt =
        abort === null ? null : workerRateLimitedResetAtFromData(transcriptData);
      const rateLimitAccounted =
        rateLimitedResetAt !== null && steps.ok && transcriptSegments === loop.attempts;
      if (rateLimitAccounted) {
        rateLimitStop = {
          model: configuredWorkerModelFromData(transcriptData),
          resetAt: rateLimitedResetAt,
        };
      }
      const configuredModel =
        refusedWorkerModel === null && rateLimitedResetAt === null
          ? null
          : configuredWorkerModelFromData(transcriptData);
      // The refused and rate-limited models are recorded before the owner stop or the fallback.
      if (refusalAccounted) await recordWorkerModelRefusal(configuredModel);
      if (rateLimitAccounted) await recordWorkerRateLimit(configuredModel, rateLimitedResetAt);
      const noRouteAccounted =
        abort !== null &&
        steps.ok &&
        transcriptSegments === loop.attempts &&
        workerNoRouteFromData(transcriptData);
      // A replaced task applies its model rule after the stops (ADR 0381).
      const noRouteFallback =
        !replacedAbort && noRouteAccounted
          ? workerNoRouteFallback(transcriptData, recordedExit.exitCode)
          : null;
      const changed =
        abort === null
          ? null
          : mainWorkTreeChangedFromData(
              transcript.ok ? transcript.data : null,
              recordedExit.exitCode,
            );
      // `accounted` needs a reported change and the attempt accounting of the transcript, both
      // runtime data. `answersThisStop` also needs the answer that names this decision.
      const accounted = changed !== null && steps.ok;
      const answersThisStop = accounted && (await answeredThisMainWorkTreeStop(loop));
      // A pending stop of a resume passed the gate as answered and ready, so `ready` takes no
      // second work tree read. Else the read follows `accounted` (ADR 0405).
      const gated = !live && mainWorkTreeStopEvent(transcriptData) !== null;
      const ready = gated || (accounted ? await workTreeReadyForOwnerDecision(loop) : false);
      // The owner answered the main work tree change decision and both conditions hold, so the
      // recorded abort can continue on the same transcript and the same continuation path as the
      // fallback relaunch.
      const resumedMainWorkTree = ready && answersThisStop;
      const rateLimitContinues = rateLimitAccounted && (changed === null || resumedMainWorkTree);
      const storedRateLimitAnswered =
        storedContinuation?.attempt !== undefined && storedContinuation.rateLimitAnswered === true;
      rateLimitAnswered =
        rateLimitContinues && (storedRateLimitAnswered || (await answeredWorkerRateLimited(loop)));
      stoppedContinuation =
        selectedReviewerFallback || resumedMainWorkTree || rateLimitAnswered
          ? {
              taskDigest: taskIdentityDigest(loop),
              ...(rateLimitStop !== null ? { attempt: loop.attempts } : {}),
              ...(selectedReviewerFallback ? { reviewerFallback: true } : {}),
              ...(resumedMainWorkTree ? { mainWorkTreeAnswered: true } : {}),
              ...(rateLimitAnswered ? { rateLimitAnswered: true } : {}),
            }
          : null;
      if (
        rateLimitStop !== null &&
        stoppedContinuation !== null &&
        JSON.stringify(loop.stoppedContinuation ?? null) !== JSON.stringify(stoppedContinuation)
      ) {
        await changeLoop(issue, { stoppedContinuation }, { preserveStopped: true });
        loop = loops.get(issue) ?? loop;
      }
      const workerFallback =
        !replacedAbort && refusalAccounted ? workerFallbackFor(configuredModel) : null;
      // One shared rule with the live finish: a reported main work tree change takes the owner
      // stop before the fallback, with or without a usable fallback (ADR 0246, ADR 0282).
      const step =
        replacedAbort || refusedWorkerModel === null
          ? null
          : await workerRefusalStep({
              changed,
              resumed: resumedMainWorkTree,
              fallback: workerFallback,
              stop: () =>
                recordMainWorkTreeChangeStop(issue, loop, {
                  stepsUsed,
                  remainingSteps,
                  changed,
                  ready,
                  accounted,
                  transcript,
                  pr: declared.declaredPr,
                  prUndeclared: declared.prUndeclared,
                  preserveStopped: true,
                }),
            });
      if (step === "stopped") return;
      if (step === "gate-refused") {
        await finishFailure(issue, loop, "aborted", {
          stepsUsed,
          remainingSteps,
          transcript,
          detail: abortDetail(abort.reason),
          preserveStopped: true,
        });
        return;
      }
      if (rateLimitContinues) {
        loop = await keepWorkerRefusalEdits(issue, loop);
        workerRefusalFallback = true;
        if (!rateLimitAnswered) {
          // Final admission chooses the fallback or records the rate-limit owner stop.
          workerFallbackSelection = {
            stepsUsed,
            remainingSteps,
            transcript,
            workerRateLimited: { model: configuredModel, resetAt: rateLimitedResetAt },
          };
        }
      }
      if (noRouteFallback !== null) {
        attemptWorkerFallback = noRouteFallback;
        workerFallbackSelection = {
          model: noRouteFallback,
          reason: "aborted",
          detail: abortDetail(abort.reason),
          stepsUsed,
          remainingSteps,
          transcript,
        };
      } else if (!replacedAbort && refusedWorkerModel !== null) {
        if (step === "fallback") {
          loop = await keepWorkerRefusalEdits(issue, loop);
          attemptWorkerFallback = workerFallback;
          workerRefusalFallback = true;
          const reason = workerModelRefusedReason(configuredModel);
          workerFallbackSelection = {
            model: workerFallback,
            reason,
            detail: reason,
            stepsUsed,
            remainingSteps,
            transcript,
          };
        } else if (resumedMainWorkTree || refusalAccounted) {
          const reason = workerModelRefusedReason(configuredModel);
          await finishFailure(issue, loop, reason, {
            stepsUsed,
            remainingSteps,
            transcript,
            detail: reason,
            preserveStopped: true,
          });
          return;
        }
      }
      const selectedFallback = selectedReviewerFallback || attemptWorkerFallback !== null;
      if (abort && !selectedFallback && !resumedMainWorkTree && !rateLimitContinues) {
        // A replaced task can continue without the former abort stop or failure. A reported main
        // work tree change still runs its stop first (ADR 0246, ADR 0381).
        if (!replacedAbort || changed !== null) {
          const stopped = await recordMainWorkTreeChangeStop(issue, loop, {
            stepsUsed,
            remainingSteps,
            changed,
            ready,
            accounted,
            transcript,
            pr: declared.declaredPr,
            prUndeclared: declared.prUndeclared,
          });
          if (stopped) return;
          await finishFailure(issue, loop, "aborted", {
            stepsUsed,
            remainingSteps,
            transcript,
            detail: abortDetail(abort.reason),
            preserveStopped: true,
          });
          return;
        }
      }
      if (!selectedFallback && !resumedMainWorkTree && !rateLimitContinues && !replacedAbort) {
        await finishFailure(issue, loop, `exit-${recordedExit.exitCode}`, {
          stepsUsed,
          remainingSteps,
          transcript,
          preserveStopped: true,
        });
        return;
      }
      // A rate limit belongs to the model, so its own rule also covers a replaced task (ADR 0380).
      if (replacedAbort && !rateLimitContinues) {
        const cause =
          refusalAccounted && refusedWorkerModel !== null
            ? "worker-refusal"
            : noRouteAccounted
              ? "no-route"
              : "another";
        const fallbackCandidate =
          cause === "worker-refusal"
            ? workerFallbackFor(configuredModel)
            : cause === "no-route"
              ? workerFallbackFor(configuredWorkerModelFromData(transcriptData))
              : null;
        const fallback = fallbackCandidate === null ? "unusable" : "usable";
        const transcriptModel = transcriptSelection.workerModel;
        const choice = replacementWorkerModel({
          cause,
          fallback,
          fallbackModel: fallbackCandidate,
          transcriptModel,
          transcriptModelRefused: isWorkerModelRefused(transcriptModel),
          reviewOnly: loop.mode === "review-only",
        });
        const failureReason =
          cause === "worker-refusal" ? workerModelRefusedReason(configuredModel) : "aborted";
        const failureDetail =
          cause === "worker-refusal" ? failureReason : abortDetail(abort.reason);
        if (choice.failure !== null) {
          await finishFailure(issue, loop, failureReason, {
            stepsUsed,
            remainingSteps,
            transcript,
            detail: failureDetail,
            preserveStopped: true,
          });
          return;
        }
        if (choice.fallback && cause === "worker-refusal") {
          loop = await keepWorkerRefusalEdits(issue, loop);
          workerRefusalFallback = true;
        }
        if (choice.fallback) attemptWorkerFallback = choice.model;
        workerReplacement = {
          cause,
          transcriptModel,
          failureReason,
          failureDetail,
          stepsUsed,
          remainingSteps,
          transcript,
        };
      }
    }
    if (!steps.ok) {
      await markNeedsOwner(issue, "unverified-steps", {
        evidence: steps.reason ?? "the step count is unreadable",
        extra: { stepsUsed, remainingSteps },
        preserveStopped: true,
      });
      return;
    }
    if (remainingSteps <= 0) {
      await finishFailure(issue, loop, "step-budget-exhausted", {
        stepsUsed,
        remainingSteps: 0,
        transcript,
        preserveStopped: true,
      });
      return;
    }
    let stepFacts = null;
    const decision = await reconcile({
      loop,
      repo: prepared.repo,
      base: prepared.base,
      gh,
      deps,
      transcript: transcript.ok ? transcript.data : null,
      onEvidence: (facts) => {
        stepFacts = facts;
      },
    });
    if (decision.status === "succeeded") {
      await finishSuccess(issue, loop, {
        stepsUsed,
        remainingSteps,
        mergedPr: decision.pr,
        transcript,
        preserveStopped: true,
      });
      return;
    }
    if (decision.status === "needs-owner") {
      await markNeedsOwner(issue, decision.reason, {
        evidence: stepFacts ?? decision.reason,
        extra: { stepsUsed, remainingSteps },
        preserveStopped: true,
      });
      return;
    }
    const recordedPr = decision.pr ?? loop.pr;
    const workerNote = uncommittedWorkerNote(decision);
    // A kept-edits resume and a worker-refusal fallback need the claim proof (ADR 0299 decision 6,
    // ADR 0370, ADR 0371).
    const keptEdits = ["worker-refusal", "interrupted-turn"].includes(decision.uncommittedSource);
    const claimChecked = keptEdits || workerRefusalFallback;
    if (claimChecked) {
      const claimReason = await keptEditsClaimReason(issue);
      if (claimReason !== null) {
        await markNeedsOwner(issue, claimReason, {
          evidence: claimReason,
          extra: {
            stepsUsed,
            remainingSteps,
            ...(stoppedContinuation ? { stoppedContinuation } : {}),
          },
          preserveStopped: true,
        });
        return;
      }
    }
    await changeLoop(
      issue,
      {
        stepsUsed,
        remainingSteps,
        pr: recordedPr,
        prUndeclared: recordedPr == null ? (loop.prUndeclared ?? null) : null,
        // The pid is part of the interrupted turn proof. A stop before the next child keeps it.
        ...(decision.uncommittedSource === "interrupted-turn"
          ? {}
          : { pid: null, startTime: null }),
        ...(stoppedContinuation || loop.stoppedContinuation ? { stoppedContinuation } : {}),
      },
      { preserveStopped: true },
    );
    if (loops.get(issue)?.status === "stopped") return;
    const launchLoop = loops.get(issue) ?? loop;
    // A reserved fallback acts only for the attempt task. A fallback that an attempt used stays
    // selected (ADR 0381).
    const reservedReviewer = taskWasReplaced(launchLoop) ? null : fallbackReviewer;
    const attemptReviewer =
      reservedReviewer ??
      transcriptSelection.reviewer ??
      (launchLoop.fallbackUsed === true ? (launchLoop.fallbackReviewer ?? null) : null);
    const workerModel = attemptWorkerFallback ?? transcriptSelection.workerModel;
    await launcher.launchIssue(issue, {
      recovery: {
        continueFrom: loop.transcript,
        pr: decision.pr ?? loop.pr,
        // The held-session check in startChild reads these roles before the attempt (ADR 0371).
        transcriptRoles: transcriptData?.roles ?? {},
        ...(workerNote === null ? {} : { workerNote }),
        workerModel,
        ...(rateLimitAnswered
          ? {
              rateLimitAnswered: true,
              rateLimitTranscriptModel: transcriptSelection.workerModel,
            }
          : {}),
        ...(workerFallbackSelection === null ? {} : { workerFallbackSelection }),
        ...(workerReplacement === null ? {} : { workerReplacement }),
        ...(claimChecked ? { keptEditsClaim: true } : {}),
        ...(attemptReviewer === null ? {} : { reviewer: attemptReviewer }),
        ...(rateLimitStop === null ? {} : { rateLimitContinuation: rateLimitStop }),
      },
    });
  };

  // Declared as a function so the resume preflight and the launcher both reach it before this
  // point in the source.
  async function setBatchRunning() {
    if (manifest.status === "running") return;
    manifest = (
      await writeManifest((value) => ({ ...value, status: "running", pauseReason: null }))
    ).manifest;
  }

  /**
   * Builds the beforeWrite callback of a changeLoop write for one loop retried from setup-failed.
   * It returns null when the manifest's `setupRetryIssues` does not name the issue. The callback
   * updates the batch manifest under the same lock before the checkpoint write. It resets a
   * terminal status to running, bumps `completionEpoch`, and clears the notification flag. A
   * delivered pull request also clears the stored overlap report and trial result. A success
   * without a pull request keeps both
   * (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
   */
  function retryCompletionReset(issue, { clearReport }) {
    if (!Array.isArray(manifest.setupRetryIssues) || !manifest.setupRetryIssues.includes(issue)) {
      return null;
    }
    return async (updateLockedManifest) => {
      const updateHeldManifest = (updater) => writeManifest(updater, {}, updateLockedManifest);
      let next;
      const changed = await updateHeldManifest(async (value) => {
        // Every retry success advances the epoch, even when an earlier success already cleared the
        // report. A finalizer that read the earlier epoch is then refused after the newer success
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        const epoch = Number.isInteger(value.completionEpoch) ? value.completionEpoch : 0;
        const terminal = value.status === "completed" || value.status === "failed";
        next = {
          ...value,
          ...(terminal ? { status: "running", pauseReason: null } : {}),
          completionEpoch: epoch + 1,
          ...(clearReport ? { completionCleared: true } : {}),
        };
        if (clearReport) {
          delete next.overlapGroups;
          delete next.overlapIncomplete;
          delete next.trialMergeGroups;
        }
        // The new epoch sends its own completion notification, even when the earlier failed run
        // already marked the batch notified
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        delete next.completionNotified;
        return next;
      });
      manifest = next == null ? await readManifest(runsRoot, id) : storedValue(next);
      // A fault hook for the crash point between the reset and the success checkpoint.
      if (changed) await deps.afterRetryCompletionClear?.();
    };
  }

  /**
   * Marks a real retry run and the loop that it retried. A batch with no retry never gets this
   * marker, and an ordinary loop success never clears the completion state
   * (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
   */
  async function markSetupRetry(issue) {
    manifest = (
      await writeManifest((value) => {
        const retried = Array.isArray(value.setupRetryIssues) ? value.setupRetryIssues : [];
        return {
          ...value,
          status: "running",
          pauseReason: null,
          setupRetryIssues: retried.includes(issue) ? retried : [...retried, issue],
        };
      })
    ).manifest;
  }

  // Records the fallback model that a running child switched to after repeated worker timeouts.
  // A terminal or another attempt's checkpoint is never changed, and an unchanged value writes
  // nothing (ADR 0288).
  const recordWorkerFallback = async (issue, attempt, model) => {
    let next = null;
    const changed = await updateLoop(runsRoot, id, issue, (current) => {
      if (current.status !== "running" || current.attempts !== attempt) return current;
      if (current.fallbackWorkerUsed === true && current.fallbackWorkerModel === model) {
        return current;
      }
      next = { ...current, fallbackWorkerUsed: true, fallbackWorkerModel: model };
      return next;
    });
    if (changed && next !== null) loops.set(issue, storedValue(next));
    return changed;
  };

  // A child start gives the resume the batch before the child can run without a record. A start
  // that throws started no child. An unowned resume has one start at a time, so the restore drops
  // no other ownership.
  const spawnOwned = async (options) => {
    const before = owned;
    owned = true;
    try {
      return await spawnHeadless({ ...options, deps });
    } catch (err) {
      owned = before;
      throw err;
    }
  };

  const launcher = createLoopLauncher({
    runsRoot,
    batchId: id,
    paths,
    prepared,
    deps: { ...deps, spawn: spawnOwned },
    gh,
    loops,
    slots,
    waiting,
    children,
    active,
    launchEnds,
    signal: controller.signal,
    isStopped: () => interrupted || hard,
    changeLoop,
    notify: sendNotification,
    planTree,
    createWorkTree,
    createPullRequestWorkTree,
    verifyWorkTree,
    reconcile,
    markNeedsOwner,
    finishSuccess,
    finishFailure,
    continueLoop,
    mainWorkTreeStopGate,
    settledReads,
    settleChild,
    flushControl,
    setPausedReason: (reason) => {
      pausedReason = reason;
    },
    onRetryClaim: markSetupRetry,
    freshWorkerModel,
    refreshRefusedWorkerModels,
    isWorkerModelRefused,
    usableWorkerFallback,
    isFallbackWorkerModel,
    recordWorkerFallback,
    cleanupSkippedWorkTree: (loop) => cleanupWorkTree({ manifest, loop, runsRoot, gh }),
    heldSessionStop,
  });

  const recover = async (issue, initial) => {
    let loop = initial;
    if (isLive(loop)) {
      // A recorded live PID is never restarted. Without a readable identity the loop needs its
      // owner instead of waiting forever (adr/0106-foreground-batch-scheduling.md decision 10).
      const current = await probeStartTime(loop.pid);
      if (pidAlive(loop.pid) && (loop.startTime == null || current === null)) {
        // Keep the recorded PID and stamp: a later resume must re-check it before any launch.
        await markNeedsOwner(issue, "unverified-process-identity", {
          evidence: "the process start stamp cannot be read",
          extra: { prUndeclared: loop.prUndeclared ?? null },
          preserveStopped: true,
        });
        return;
      }
      // One cache per wait, so a live owner's start time is probed once per cache age window
      // and not on every 250 ms poll. The first check above stays fresh.
      const cache = startTimeCache({ probe: probeStartTime });
      while (await ownerStillLive(loop, cache)) {
        if (interrupted || hard) return;
        // This wait takes over the live child, which gives the resume the batch.
        owned = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      slots.delete(issue);
    }
    // A control request that outlived its supervisor is applied here, after any recorded child
    // is proven dead and before the loop can continue on its old task or state.
    const control = await readControlRequest({ paths, batchId: id, item: issue });
    if (control !== null && !control.ok) {
      logWarn(`${itemLabel(issue)}: the control request is unreadable: ${control.reason}`);
    }
    if (control !== null && control.ok) {
      try {
        await applyUnsettledRequest(issue, loop, control.request, true);
      } catch (err) {
        logWarn(
          `control request for item ${issue}: ${err?.message ?? err}. The request stays pending`,
        );
        return;
      }
      await removeControl({ paths, batchId: id, item: issue });
      return;
    }
    if (loop.status === "needs-owner") {
      const applied = await applyDecisionAnswer(issue, loop);
      if (applied.kind !== "resume") return;
      loop = applied.loop;
    }
    await continueLoop(issue, loop);
  };

  // Fill the loop slots from the frozen set in order. A waiting issue and a pending decision
  // are polled outside the queue.
  for (const issue of manifest.issues) {
    const loop = loops.get(issue);
    if (loop.status === "waiting") waiting.add(issue);
    else if (loop.status === "needs-owner") pendingDecisions.add(issue);
    else if (resumeActsOn(loop)) {
      remaining.add(issue);
    }
  }
  const nextIssue = () => {
    for (const issue of manifest.issues) if (remaining.has(issue)) return issue;
    return null;
  };
  const waits = createWaitPolling({
    runsRoot,
    batchId: id,
    repo: prepared.repo,
    gh,
    signal: controller.signal,
    issues: () => manifest.issues,
    waiting,
    pendingDecisions,
    slots,
    remaining,
    loops,
    active,
    releaseEndedClaims,
    clock,
    pollIntervalMs,
    changeLoop,
    notify: sendNotification,
    progress,
    applyDecisionAnswer,
    withLoopResult,
    isLive,
    isStopped: () => interrupted || hard,
    releaseOwnClaim: (issue) => releaseOwnClaim(runsRoot, prepared.repoKey, issue, id),
  });

  for (const issue of manifest.issues) {
    const loop = loops.get(issue);
    if (loop !== null && isLive(loop)) {
      // This check and the pre-wait identity check read the injectable probe. A fresh cache
      // keeps this read fresh.
      const cache = startTimeCache({ probe: probeStartTime });
      if (await ownerAlive({ pid: loop.pid, startTime: loop.startTime }, cache)) slots.add(issue);
    }
  }
  await waits.refreshPendingDecisions();
  await notifyOwnerMergeOnly();
  // An issue that already holds a slot is taken for its own recovery or launch. A new issue
  // enters only while a slot is free.
  const canTake = () => {
    const issue = nextIssue();
    if (issue === null) return false;
    return slots.has(issue) || slots.size < prepared.loops;
  };
  waits.start();
  for (;;) {
    await processControlRequests();
    while (!interrupted && !hard && pausedReason === null && canTake() && remaining.size > 0) {
      const issue = nextIssue();
      remaining.delete(issue);
      const runOne = async () => {
        let current = await readLoop(runsRoot, id, issue);
        if (current === null) {
          const item = (manifest.items ?? []).find((entry) => entry.key === issue);
          if (item === undefined) return;
          current = queuedLoop(paths, id, item, prepared.maxSteps);
        }
        loops.set(issue, current);
        if (!start && current.status === "succeeded" && current.cleanup === null) {
          const cleanup = await cleanupWorkTree({ manifest, loop: current, runsRoot, gh }).catch(
            (err) => ({ removed: false, reason: err.message }),
          );
          await changeLoop(issue, { cleanup });
          await releaseOwnClaim(runsRoot, prepared.repoKey, issue, id);
          return;
        }
        if (terminal(current.status) && !isSetupRetry(current)) return;
        if (current.status === "needs-owner") {
          pendingDecisions.add(issue);
          return;
        }
        halt();
        const appliedAnswer = current.decisionAnswer != null;
        if (!start) {
          // A resume reconciles one recovered loop before it can launch, so it never restarts
          // blindly. A counted attempt or a recorded answer never takes the fresh-launch path.
          const hasTranscript =
            current.status !== "queued" ||
            (await stat(current.transcript).then(
              () => true,
              () => false,
            ));
          if (!isSetupRetry(current) && (hasTranscript || current.attempts > 0 || appliedAnswer)) {
            launching.add(issue);
            try {
              await recover(issue, current);
            } finally {
              launching.delete(issue);
              controlApplied.delete(issue);
            }
            return;
          }
        }
        const launch = async () => {
          launching.add(issue);
          try {
            await launcher.launchIssue(issue, { retrySetup: isSetupRetry(current) });
          } catch (err) {
            if (!err?.batchWide) throw err;
          } finally {
            launching.delete(issue);
          }
        };
        if (start && appliedAnswer) {
          await launch();
          return;
        }
        await launch();
      };
      await withLoopOwnership(issue, runOne);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await notifyOwnerMergeOnly();
    if (hard || interrupted) break;
    if (pausedReason !== null && active.size === 0) break;
    if (waits.pollingNeeded()) waits.beginPollLog();
    if (active.size > 0) {
      const racers = [...active.values()];
      let pollElapsed = false;
      let controlElapsed = false;
      const pollController = new AbortController();
      const controlController = new AbortController();
      const controlSignal = AbortSignal.any([controller.signal, controlController.signal]);
      racers.push(
        defaultSleep(CONTROL_POLL_INTERVAL_MS, controlSignal).then(() => {
          controlElapsed = true;
        }),
      );
      if (waits.pollingNeeded()) {
        const pollSignal = AbortSignal.any([controller.signal, pollController.signal]);
        racers.push(
          waits.waitForNext(pollSignal).then(() => {
            pollElapsed = true;
          }),
        );
      }
      await Promise.race(racers);
      pollController.abort();
      controlController.abort();
      if (interrupted || hard) break;
      if (pollElapsed) {
        waits.advance();
        await waits.poll();
        await notifyOwnerMergeOnly();
      } else if (controlElapsed) {
        await processControlRequests();
      }
      continue;
    }
    if (pausedReason !== null) break;
    if (!waits.anyWait()) break;
    if (waits.waitingPollNeeded()) {
      let controlElapsed = false;
      const controlController = new AbortController();
      const controlSignal = AbortSignal.any([controller.signal, controlController.signal]);
      await Promise.race([
        waits.waitForNext(controller.signal),
        defaultSleep(CONTROL_POLL_INTERVAL_MS, controlSignal).then(() => {
          controlElapsed = true;
        }),
      ]);
      controlController.abort();
      if (interrupted || hard) break;
      if (controlElapsed) {
        await processControlRequests();
        continue;
      }
      waits.advance();
      await waits.poll();
      await notifyOwnerMergeOnly();
      continue;
    }
    // Only pending decisions remain. Apply a live answer that already arrived, then stop.
    await processControlRequests();
    await waits.poll({ waiting: false });
    if (remaining.size > 0) continue;
    await processControlRequests();
    if (remaining.size > 0) continue;
    break;
  }
  waits.endPollLog();
  // A resume runs its recovered loops one at a time; this drains any that the pass left live.
  while (active.size > 0 && !hard) await Promise.race(active.values());

  return finalize();
}

async function updateManifestReturning(runsRoot, id, updater, options = {}) {
  let next;
  const changed = await updateManifest(
    runsRoot,
    id,
    async (value) => {
      next = await updater(value);
      return next;
    },
    options,
  );
  const manifest = next == null ? await readManifest(runsRoot, id) : storedValue(next);
  return { manifest, changed };
}
