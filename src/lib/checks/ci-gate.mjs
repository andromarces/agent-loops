// Evaluates the `--require-ci` finish gate: every required status check passed
// on the commit GitHub evaluates for the pull request. Check runs and commit
// statuses are both considered, because a required name can appear as either
// type.
//
// The `gh` runner is injected so a caller can run the gate against captured
// responses. The default runner shells out to the `gh` CLI.
import { setTimeout as delay } from "node:timers/promises";
import { evaluateContext, contextLabel, evaluatedState } from "./commit-entries.mjs";
import { oneLine, readableErrorText } from "../error-message.mjs";
import { logWarn } from "../log.mjs";
import { canceledError } from "../sigint.mjs";
import { boundedCall, failureOf, ReadFailure, readTimeout, withSignal } from "./bounded-call.mjs";
import { KILL_GRACE_MS } from "../exec.mjs";
import {
  DEFAULT_READ_TIMEOUT_MS,
  isCleanServerError,
  isTransportFailure,
  runGh,
} from "./gh-api.mjs";
import {
  UNKNOWN,
  prInfo,
  repoSlug,
  readRulesetState,
  requiredAbsence,
  requiredContexts,
  requiredResolutionRefusal,
} from "./ci-required-sources.mjs";

function fail(reason) {
  return { ok: false, reason };
}

const label = ({ context }) => contextLabel(context.name, context.appId);

/** The refusal for a reviewed state that cannot finish, or null when it is a clean reviewed commit. */
function reviewedRefusal(reviewed, workerAfterReview) {
  if (!reviewed) {
    return fail(
      workerAfterReview
        ? "a worker turn ran after the last review, and a reviewer turn on the current state must come before finish"
        : "the latest reviewer turn has no reviewed state",
    );
  }
  return reviewed.clean ? null : fail("the reviewed work tree is not clean");
}

const headDiffers = () => fail("the PR head differs from the reviewed commit");

/** The refusal for a pull request whose merge state is `BLOCKED` after the check pass. */
const MERGE_BLOCKED_REFUSAL =
  "the PR merge state is blocked (a required check, review, or other required rule is unmet)";

// Every merge state GitHub's GraphQL `mergeStateStatus` reports that the gate can
// act on. A value outside this set, and a missing or null one, is a state the
// gate cannot read, so it refuses on both the per-check path and the absence path
// `UNSTABLE` means a check is failing, which the per-check
// path judges by name, and `HAS_HOOKS` and `DRAFT` report no unmet rule the gate
// enforces; `BLOCKED` refuses at the end of both paths. `UNKNOWN` is deliberately
// absent: GitHub computes it lazily, so it states no outcome either.
const MERGE_STATES = new Set([
  "BEHIND",
  "BLOCKED",
  "CLEAN",
  "DIRTY",
  "DRAFT",
  "HAS_HOOKS",
  "UNSTABLE",
]);

// The merge-state refusals the gate makes before it reads any check: behind its
// base, merge conflicts, and a state the gate cannot read. `UNKNOWN`, which GitHub
// computes lazily, a missing state, and a value outside `MERGE_STATES` are all the
// last kind. Shared with the status read so it cannot report a pass for a state the
// gate refuses.
function earlyMergeRefusal(mergeState) {
  if (mergeState === "BEHIND") {
    return "the PR is behind its base branch";
  }
  if (mergeState === "DIRTY") {
    return "the PR has merge conflicts (merge state DIRTY)";
  }
  // The merge state is validated before either path, so the relaxed absence path
  // applies exactly the same merge-state condition as the per-check path. A state
  // that is missing, null, empty, or not one GitHub documents settles nothing, and
  // a state the gate cannot read is not a clean one, so it refuses on both paths
  // rather than passing the absence path on a reply it never understood.
  if (!MERGE_STATES.has(mergeState)) {
    return "GitHub reports the PR merge state as unknown (computed lazily; retry shortly)";
  }
  return null;
}

const RULESETS_UNREADABLE =
  "the repository rulesets could not be read, so the gate cannot tell which required checks the base branch requires";

/** The structured reason of a rulesets read that settled nothing. A caller never matches the text. */
export const RULESETS_UNREADABLE_CODE = "rulesets-unreadable";

/**
 * Refuses unless the PR head equals the reviewed commit, the reviewed tree is clean, and every
 * required check passed. It also refuses a PR behind its base under a strict rule, with merge
 * conflicts, or in an unknown or blocked merge state. A failed named check keeps its name, and
 * any remaining block fails closed. An unreadable repository-rulesets read refuses, whatever the
 * other sources hold. An empty required-check union fails closed unless every source stated that it
 * holds none. The call rejects with `isCanceled` on a cancel and `timedOut` after `timeoutMs`.
 * @param {{ pr: number, reviewed: object | null, workerAfterReview?: boolean, cwd: string, gh?: Function, timeoutMs?: number, signal?: AbortSignal | null }} options
 * @returns {Promise<{ ok: true, commit: string, noRequiredChecks?: true } | { ok: false, reason: string }>}
 */
export async function checkCi({
  pr,
  reviewed,
  workerAfterReview = false,
  cwd,
  gh = runGh,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  signal = null,
}) {
  return boundedGateRead({ reviewed, workerAfterReview, gh, timeoutMs, signal }, (call) =>
    judgeCi({ pr, reviewed, cwd, gh: call }),
  );
}

/**
 * Refuses unless the PR is open, its head equals the reviewed commit, and the reviewed tree is
 * clean. A closed or merged PR refuses even when its head is unchanged. This is the head
 * part of `checkCi` alone, so it reads no required-check source. It evaluates no merge state and
 * claims no check result. It serves a repository whose required-check sources settle nothing, where
 * `checkCi` refuses every finish. The call rejects with `isCanceled` on a cancel and
 * `timedOut` after `timeoutMs`.
 * @param {{ pr: number, reviewed: object | null, workerAfterReview?: boolean, cwd: string, gh?: Function, timeoutMs?: number, signal?: AbortSignal | null }} options
 * @returns {Promise<{ ok: true, commit: string } | { ok: false, reason: string }>}
 */
export async function checkPrHead({
  pr,
  reviewed,
  workerAfterReview = false,
  cwd,
  gh = runGh,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  signal = null,
}) {
  return boundedGateRead(
    { reviewed, workerAfterReview, gh, timeoutMs, signal },
    // The one PR read: its merge-state field is ignored, so no merge state is evaluated or claimed.
    (call) => prInfo(call, pr, cwd),
    (info) => {
      if (info.state !== "OPEN") {
        return fail(
          typeof info.state === "string"
            ? `PR ${pr} is ${info.state.toLowerCase()}, not open`
            : `PR ${pr} has no readable state, so it is not known to be open`,
        );
      }
      if (info.headRefOid !== reviewed.head) {
        return headDiffers();
      }
      return { ok: true, commit: info.headRefOid };
    },
  );
}

/** Throws the cancel error (`isCanceled`) when `signal` is aborted. */
function throwIfCanceled(signal) {
  if (signal?.aborted) {
    throw canceledError();
  }
}

/**
 * Whether `err` is the deadline of `call` and not an earlier failure. A failure that a group captured
 * before the deadline fired stays the outcome, so a deadline that expires while the canceled siblings
 * settle cannot replace it.
 */
function readExpired(call, err) {
  return call.deadline.aborted && !(err instanceof ReadFailure && !err.expired);
}

// The bounded read that `checkCi` and `checkPrHead` share. A cancel wins over every other outcome:
// before the read, when the reviewed state refuses, and after the read. `read(call)` runs on the
// bounded runner, and `judge(value)` runs on its value once the cancel check has passed.
// The read ends after timeoutMs and when signal aborts; a cancel starts no read and rejects with isCanceled.
// A deadline rejects with timedOut set and a timeout message, never a verified compare.
async function boundedGateRead(
  { reviewed, workerAfterReview, gh, timeoutMs, signal },
  read,
  judge = (value) => value,
) {
  throwIfCanceled(signal);
  // workerAfterReview names a worker turn after the last review, so the refusal states the turn order.
  const refused = reviewedRefusal(reviewed, workerAfterReview);
  if (refused) {
    return refused;
  }
  const call = boundedCall(gh, timeoutMs, signal);
  let value;
  try {
    value = await read(call);
  } catch (err) {
    throwIfCanceled(signal);
    if (readExpired(call, err)) {
      throw readTimeout(timeoutMs);
    }
    throw failureOf(err);
  }
  throwIfCanceled(signal);
  return judge(value);
}

// The reads that `judgeCi` and `readRequiredChecks` both start with: the PR, the
// repository slug, and the required contexts. The slug read starts beside the PR
// read and is awaited only after the PR refusals; a failure of it surfaces then. It
// ends and settles before the preamble returns, so no `gh` child outlives it. A failure leaves as a
// `ReadFailure` that records whether the deadline had fired when the failure was captured, so a
// cleanup that outlasts the deadline cannot turn that failure into a timeout.
// `refuseInfo(info)` runs right after the PR read and `refuseUnknownRuleset(info)`
// after the contexts read. A truthy return from either comes back as `{ stop }`, so
// each caller keeps its own refusal order and wording. Otherwise the result is
// `{ info, slug, required }`. With `rulesetsOnly`, `required` holds the `rulesetState` alone, read by
// `readRulesetState`, for a caller that judges nothing else.
async function readCiPreamble({
  gh,
  cwd,
  pr,
  refuseInfo,
  refuseUnknownRuleset,
  rulesetsOnly = false,
}) {
  const canceler = new AbortController();
  const slugRead = repoSlug(withSignal(gh, canceler.signal), cwd);
  slugRead.catch(() => {});
  try {
    const info = await prInfo(gh, pr, cwd);
    const infoStop = refuseInfo(info);
    if (infoStop) {
      return { stop: infoStop };
    }
    const slug = await slugRead;
    const required = rulesetsOnly
      ? { rulesetState: await readRulesetState(gh, slug, info.baseRefName, cwd) }
      : await requiredContexts(gh, slug, info.baseRefName, pr, cwd);
    if (required.rulesetState === UNKNOWN) {
      return { stop: refuseUnknownRuleset(info) };
    }
    return { info, slug, required };
  } catch (err) {
    throw err instanceof ReadFailure ? err : new ReadFailure(err, gh.deadline?.aborted ?? false);
  } finally {
    canceler.abort();
    await Promise.allSettled([slugRead]);
  }
}

// Judges each required context on the commit GitHub evaluates.
async function evaluateRequired(gh, slug, info, cwd, contexts, strict) {
  const { commit, runs, statuses } = await evaluatedState(gh, slug, info, cwd, strict);
  const findings = contexts.map((context) => ({
    context,
    failure: evaluateContext(context, commit, runs, statuses),
  }));
  return { commit, findings };
}

// The judgment of `checkCi` after its early guards.
async function judgeCi({ pr, reviewed, cwd, gh }) {
  const preamble = await readCiPreamble({
    gh,
    cwd,
    pr,
    refuseInfo: (info) => {
      const early = earlyMergeRefusal(info.mergeStateStatus);
      if (early) {
        return fail(early);
      }
      if (info.headRefOid !== reviewed.head) {
        return headDiffers();
      }
      return null;
    },
    // An unknown ruleset read refuses the finish whatever the rest of the union
    // holds. Its own reply may carry a required-status rule this caller never saw,
    // and a non-empty union from another source would otherwise let the per-check
    // pass judge only the names it saw, so a ruleset-required check could be skipped.
    //
    // A successful read that found no rule is not in this branch. It contributes no
    // contexts, and the per-check pass runs on the other sources. A classic-only
    // repository whose required checks passed therefore still finishes. The read
    // is still not a positive absence, so the empty-union refusal below names it.
    refuseUnknownRuleset: () => fail(RULESETS_UNREADABLE),
  });
  if (preamble.stop) {
    return preamble.stop;
  }
  const { info, slug } = preamble;
  const { contexts: required } = preamble.required;
  // A blocked merge state still refuses below, so an absent check set cannot pass a
  // pull request another required rule blocks.
  const absence = requiredAbsence(preamble.required);
  // An unproven source is named in the refusal, so a reader sees which source settled nothing.
  if (absence?.unproven) {
    return fail(
      `no required checks were found for the base branch, and ${absence.unproven.join(" and ")} did not state that it holds no required check, so the gate cannot tell a base branch with no required check from one whose check it never saw`,
    );
  }
  const noRequiredChecks = absence?.absent === true;
  // An established absence passes with noRequiredChecks: true, which a caller can tell apart from a gated pass on a checked branch.
  if (noRequiredChecks) {
    if (info.mergeStateStatus === "BLOCKED") {
      return fail(
        "the PR merge state is blocked (a required review or another required rule is unmet)",
      );
    }
    return { ok: true, commit: info.headRefOid, noRequiredChecks: true };
  }
  const { commit, findings } = await evaluateRequired(gh, slug, info, cwd, required, false);
  const first = findings.find(({ failure }) => failure);
  if (first) {
    return fail(first.failure.reason);
  }
  // Run this after the per-check pass so a named check refusal keeps its name. A blocked merge
  // state fails closed, because another unmet rule reports it too (ADR 0012).
  if (info.mergeStateStatus === "BLOCKED") {
    return fail(MERGE_BLOCKED_REFUSAL);
  }

  return { ok: true, commit };
}

// The pause before one retry of a transient pre-declare read. It sits inside the read's bound, so a
// retry that has no time left never starts.
const RETRY_PAUSE_MS = 500;

// The classic-protection read runs without `--include`, so a server error reaches the caller as
// text such as `gh: Bad Gateway (HTTP 502)` instead of a status block. Only the pre-declare retry
// reads this form, and only for that one read.
const CLASSIC_PROTECTION_SERVER_ERROR =
  /^gh api \S+\/protection failed: [\s\S]*\(HTTP (?:500|502|503|504)\)$/;

/**
 * Whether a failed pre-declare read is one the check wait retries: a clean server error or a known
 * transport failure. A read that tags itself `transient`, such as the paged rulesets read, is one.
 * A `gh pr view` or `gh repo view` failure carries the reply it read, judged by the wait's own
 * classifier. The classic-protection read reports a server error as text, so its exact ending is
 * the third form.
 */
function isTransientRead(err) {
  const failure = failureOf(err);
  if (failure?.transient === true) return true;
  const reply = failure?.result;
  if (
    reply &&
    typeof reply.stdout === "string" &&
    typeof reply.stderr === "string" &&
    (isCleanServerError(reply) || isTransportFailure(reply))
  ) {
    return true;
  }
  return (
    typeof failure?.message === "string" &&
    CLASSIC_PROTECTION_SERVER_ERROR.test(failure.message.trim())
  );
}

const GRACE_EXPIRED = Symbol("confirm-read grace expired");

/**
 * Runs the pre-declare confirm read, and returns no later than the deadline plus the child-exit
 * grace one read already has. A retry that is still running at that cap loses, and the caller
 * reports the timeout. The call does not await that child: the runner's kill reaches it, and it
 * settles in the background. This is an approved known limit. A cancel wins over the grace.
 */
async function readWithinGrace(read, { timeoutMs, deadlineAt, graceMs, now, signal }) {
  const cap = deadlineAt + graceMs;
  const controller = new AbortController();
  const grace = delay(Math.max(0, cap - now()), undefined, { signal: controller.signal }).then(
    () => GRACE_EXPIRED,
    () => null,
  );
  // A read still running at the cap is left to the runner's kill and settles in the background.
  read.catch(() => {});
  try {
    const value = await Promise.race([read, grace]);
    if (value === GRACE_EXPIRED || now() >= cap) {
      throwIfCanceled(signal);
      throw readTimeout(timeoutMs);
    }
    return value;
  } finally {
    controller.abort();
  }
}

/**
 * Waits before one retry, and reports false when the read's deadline or a cancel ended the wait.
 * The wait ends on the same deadline as the read, so no retry starts after it.
 */
async function pauseForRetry(deadline, signal) {
  const bound = signal ? AbortSignal.any([deadline, signal]) : deadline;
  if (bound.aborted) return false;
  try {
    await delay(RETRY_PAUSE_MS, undefined, { signal: bound });
  } catch {
    return false;
  }
  return !bound.aborted;
}

/**
 * Why a run that declares `pr` can never finish through the `--require-ci` gate, or null. Reads the
 * PR base repository rulesets once, as the gate does, beside the protection source, and only an
 * unsettled rulesets read waits for it. A failed protection read ends in null. The call reports the
 * one answer the gate refuses whatever the other sources hold: a repository-rulesets read that
 * settled nothing, such as the Free-plan 403. A read that fails otherwise, such as the network,
 * logs a warning and returns null, because the gate can read the sources at finish. `when`
 * completes that warning with "at start" for a `--pr` start, or the point where a worker-opened PR
 * declaration reads. With `retryTransient`, a clean server error, a classic-protection server
 * error, or a known transport failure is retried inside `timeoutMs`. The call returns no later
 * than the entry deadline plus `childExitGraceMs`, and a retry child still running at that cap is
 * left to the runner's kill in the background. A read that still fails at that point keeps the
 * warning-and-null outcome. A cancel keeps the outcome and log lines of a cancel during the first
 * read.
 * @param {{ pr: number, cwd: string, gh?: Function, timeoutMs?: number, when?: string, signal?: AbortSignal | null, retryTransient?: boolean, childExitGraceMs?: number, now?: () => number }} options
 * @returns {Promise<{ code: string, message: string } | null>} the structured reason, or null
 */
export async function unreadableGateReason({
  pr,
  cwd,
  gh = runGh,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  when = "at start",
  signal = null,
  retryTransient = false,
  childExitGraceMs = KILL_GRACE_MS,
  now = Date.now,
}) {
  // The signal ends a call that a runner does not bound itself, so a hung `gh` cannot hold the start open.
  // A canceled call rejects with `isCanceled` set instead of logging a warning and returning null.
  const call = boundedCall(gh, timeoutMs, signal);
  // The retry deadline is fixed at entry. The clock decides whether a retry may start, so a
  // deadline timer that fires late never admits a second read.
  const startedAt = now();
  const retryDeadline = startedAt + timeoutMs;
  // A canceled read fails like any other read, so the cancel is told from the failure by the signal.
  const readPreamble = async () => {
    for (;;) {
      try {
        return await readCiPreamble({
          gh: call,
          cwd,
          pr,
          refuseInfo: () => null,
          refuseUnknownRuleset: () => RULESETS_UNREADABLE,
          rulesetsOnly: true,
        });
      } catch (err) {
        throwIfCanceled(signal);
        if (!retryTransient || !isTransientRead(err) || now() >= retryDeadline) {
          throw err;
        }
        if (!(await pauseForRetry(call.deadline, signal))) {
          throw err;
        }
        if (now() >= retryDeadline) {
          throw err;
        }
      }
    }
  };
  try {
    const preamble = retryTransient
      ? await readWithinGrace(readPreamble(), {
          timeoutMs,
          deadlineAt: retryDeadline,
          graceMs: childExitGraceMs,
          now,
          signal,
        })
      : await readPreamble();
    throwIfCanceled(signal);
    return preamble.stop == null
      ? null
      : { code: RULESETS_UNREADABLE_CODE, message: preamble.stop };
  } catch (err) {
    throwIfCanceled(signal);
    logWarn(
      `the required-check sources of PR ${pr} could not be read ${when}: ${oneLine(readableErrorText(failureOf(err)))}`,
    );
    return null;
  }
}

/**
 * Reads the required-check status for the reviewed commit, which a declared-PR
 * run supplies to each reviewer prompt. The read is evidence for the
 * reviewer, not a gate.
 *
 * The status is bound to `head`, the local reviewed commit. The PR is read once,
 * and the check runs and commit statuses come from `commits/{sha}` by SHA, so a PR
 * head that moves away and back cannot put another commit's checks in the status
 * A PR head that differs from `head`, or a read with no local
 * `head`, is unresolved, because the gate would judge the other commit.
 *
 * The read judges what the gate judges: the required contexts come from
 * `requiredContexts`, the commit from `evaluatedState` (the test merge commit when
 * it carries a check, otherwise the head), every page of both replies, and each
 * context from `evaluateContext`. A pass therefore never describes a state the gate
 * refuses. The read is stricter where it can be: a reply it cannot parse or
 * interpret, a failed read of the required names, a ruleset source that settles
 * nothing, and no required context are unresolved. A failing entry wins over a
 * pending one for the same name, and a required check with no run or status reads
 * as pending.
 *
 * It never throws, except for a caller cancel: an aborted `signal` starts no read
 * and rejects with `isCanceled` set. A failed read is `unresolved`, because
 * the reviewer keeps its own read as the fallback and a turn must not fail over
 * supplied evidence.
 *
 * Every status carries `advisory: true`, for one reason: the status is a report,
 * and `--require-ci` re-reads GitHub and enforces the condition. The status is a
 * snapshot taken before the turn, so a check that starts or finishes later is not
 * in it.
 * `clean` is whether the reviewed work tree is clean. The gate refuses a tree that
 * is not clean, so a pass is withheld unless `clean` is true; the default is the
 * safe one. Every other refusal the gate makes before it reads a check is a
 * withheld pass here too: no reviewed head, a PR head other than the reviewed one,
 * and a merge state it refuses.
 * @param {{ pr: number, cwd: string, head?: string | null, clean?: boolean, gh?: Function, timeoutMs?: number, signal?: AbortSignal | null }} options
 * @returns {Promise<{ pr: number, head: string | null, status: "pass" | "failing" | "pending" | "unresolved", checks: string[], summary: string, advisory: true }>}
 */
export async function readRequiredChecks(options) {
  const status = await readStatus(options);
  // A cancel that arrived while the reads were cleaned up wins over the status.
  throwIfCanceled(options.signal);
  return status;
}

async function readStatus({
  pr,
  cwd,
  head = null,
  clean = false,
  gh = runGh,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  signal = null,
}) {
  const report = (status, checks, summary, prHead = null) => ({
    pr,
    head: prHead,
    status,
    checks,
    summary,
    advisory: true,
  });
  const unresolved = (summary, prHead = null) => report("unresolved", [], summary, prHead);

  throwIfCanceled(signal);
  // The read is bounded, and the signal terminates the child, so a hung `gh`
  // cannot stall the dispatch or outlive it. A group of reads adds its own
  // signal, so a failed read cancels its siblings without reading as a timeout
  // of the whole bound.
  const call = boundedCall(gh, timeoutMs, signal);
  let prHead = null;
  try {
    const preamble = await readCiPreamble({
      gh: call,
      cwd,
      pr,
      refuseInfo: (info) => {
        prHead =
          typeof info.headRefOid === "string" && info.headRefOid !== "" ? info.headRefOid : null;
        if (prHead === null) {
          return unresolved(`unread: the PR head for PR ${pr} could not be resolved`);
        }
        if (head === null) {
          return unresolved(
            `unread: PR ${pr} head ${prHead} cannot be compared with a local reviewed head`,
            prHead,
          );
        }
        if (prHead !== head) {
          return unresolved(
            `unread: PR ${pr} head ${prHead} differs from the local reviewed head ${head}`,
            prHead,
          );
        }
        return null;
      },
      // The same refusal the gate makes: a ruleset read that settled nothing can
      // hide a required check. `requiredResolutionRefusal` refuses an empty union.
      refuseUnknownRuleset: () =>
        unresolved(
          `unread: the repository rulesets could not be read for PR ${pr} on PR head ${head}`,
          head,
        ),
    });
    if (preamble.stop) {
      return preamble.stop;
    }
    const { info, slug } = preamble;
    const { contexts } = preamble.required;
    const sourceRefusal = requiredResolutionRefusal(preamble.required, pr, ` on PR head ${head}`);
    if (sourceRefusal) {
      return unresolved(`unread: ${sourceRefusal}`, head);
    }
    // The commit is the gate's own selection, so the read judges the state the
    // gate judges and cannot pass a state the gate refuses.
    const { commit, findings } = await evaluateRequired(call, slug, info, cwd, contexts, true);
    const ofKind = (...kinds) =>
      findings.filter(({ failure }) => failure && kinds.includes(failure.kind));
    const failing = ofKind("failing");
    const waiting = ofKind("pending", "missing");
    // A pass is withheld for a state the gate refuses: a work tree that is not clean,
    // or a merge state. A failing or pending
    // status is already not a pass, so it keeps its own word.
    const refusal =
      (clean === true ? null : "the reviewed work tree is not clean") ??
      earlyMergeRefusal(info.mergeStateStatus) ??
      (info.mergeStateStatus === "BLOCKED" ? MERGE_BLOCKED_REFUSAL : null);
    const on = `on PR head ${head}${commit === head ? "" : ` (evaluated on test merge commit ${commit})`}`;
    if (failing.length > 0) {
      return report(
        "failing",
        failing.map(label),
        `failing required checks ${on}: ${failing.map(label).join(", ")}`,
        head,
      );
    }
    if (waiting.length > 0) {
      return report(
        "pending",
        waiting.map(label),
        `a required check is pending or has not reported ${on}: ${waiting.map(label).join(", ")}`,
        head,
      );
    }
    if (refusal) {
      return unresolved(`unread: ${refusal} on PR head ${head}`, head);
    }
    return report(
      "pass",
      findings.map(label),
      `all ${findings.length} required checks passed ${on}`,
      head,
    );
  } catch (err) {
    // A failure decided before the deadline stays the outcome, whatever the
    // deadline does while the cancelled siblings settle.
    throwIfCanceled(signal);
    const detail = readExpired(call, err)
      ? `the read timed out after ${timeoutMs}ms`
      : oneLine(readableErrorText(failureOf(err)));
    return unresolved(`unread: ${detail}`, prHead);
  }
}
