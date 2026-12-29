import { readFile } from "node:fs/promises";
import { isContextLimit } from "./context-limit.mjs";
import { agentHas, normalizeAgent } from "./agent-kinds.mjs";
import { recordCliChange, recordModelChange } from "./change-records.mjs";
import {
  latestWorkerNoRouteFromData,
  latestWorkerRateLimitedFromData,
  latestWorkerRefusedModelFromData,
  reviewerRefusalFromData,
} from "./refusal.mjs";
import { logInfo, logWarn } from "./log.mjs";
import { readableErrorText } from "./error-message.mjs";
import { isFatalTurnError } from "./snapshot.mjs";
import {
  MODES,
  REPORT_FORMATS,
  ROLE_KINDS,
  recordedReviewerSandbox,
  reviewerSandboxError,
} from "./args.mjs";
import { sha256 } from "./hash.mjs";
import { mainWorkTreeStopEvent } from "./refusal.mjs";
import { normalizeStoredIsolateRoles } from "./isolate-roles.mjs";
import { validateStartupFileGuard } from "./startup-file-guard.mjs";
import { readSessionRecord } from "./session-record.mjs";

/**
 * Reads the earlier headless run from its `--transcript` file, the only record
 * that holds the final role session ids. A session record that a crashed run left outside the
 * work tree can add the id of one claude first turn (ADR 0027). Rejects a file that is
 * unreadable, not JSON, has `events` that are not a list, or is missing a role
 * with a string `kind`, a string or null `sessionId`, and no `sessionUnconfirmed` or `conversationReplaced`, or a boolean one.
 * @param {string} path
 * @returns {Promise<{ cwd: string, roles: object, events?: object[] }>}
 */
export async function readContinuation(path) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (err) {
    throw new Error(`--continue-from cannot read ${path}: ${readableErrorText(err)}`);
  }
  let transcript;
  try {
    transcript = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`--continue-from ${path} is not valid JSON.`);
  }
  if (!transcript?.roles || typeof transcript.roles !== "object") {
    throw new Error(`--continue-from ${path} has no roles, so it is not an agent-loop transcript.`);
  }
  if (transcript.events !== undefined && !Array.isArray(transcript.events)) {
    throw new Error(`--continue-from ${path} has events that are not a list.`);
  }
  for (const role of ROLE_KINDS) {
    const earlier = transcript.roles[role];
    if (
      typeof earlier?.kind !== "string" ||
      (earlier.sessionId !== null && typeof earlier.sessionId !== "string") ||
      (earlier.sessionUnconfirmed !== undefined &&
        typeof earlier.sessionUnconfirmed !== "boolean") ||
      (earlier.timeoutWorkerNotePending !== undefined &&
        typeof earlier.timeoutWorkerNotePending !== "boolean") ||
      (earlier.conversationReplaced !== undefined &&
        typeof earlier.conversationReplaced !== "boolean") ||
      (earlier.pendingFullRules !== undefined && typeof earlier.pendingFullRules !== "boolean") ||
      (earlier.compactedInstructionsPending !== undefined &&
        typeof earlier.compactedInstructionsPending !== "boolean") ||
      (earlier.bodyEditRulesPending !== undefined &&
        typeof earlier.bodyEditRulesPending !== "boolean") ||
      (earlier.taskSentTo !== undefined && typeof earlier.taskSentTo !== "string") ||
      (earlier.sessionPromptBytes !== undefined &&
        (!Number.isSafeInteger(earlier.sessionPromptBytes) || earlier.sessionPromptBytes < 0)) ||
      (earlier.lastReport !== undefined &&
        (earlier.lastReport === null ||
          typeof earlier.lastReport !== "object" ||
          Array.isArray(earlier.lastReport))) ||
      (earlier.lastReportAt !== undefined && typeof earlier.lastReportAt !== "string") ||
      (earlier.lastReportOrder !== undefined &&
        (!Number.isSafeInteger(earlier.lastReportOrder) || earlier.lastReportOrder < 0))
    ) {
      throw new Error(`--continue-from ${path} has an invalid ${role} role.`);
    }
  }
  await applySessionRecord(path, bytes, transcript);
  return transcript;
}

/** Returns true for a parsed report object that a checkpoint can carry. */
function isReportObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

/** True for a report whose checkpoint fields are each absent, null, or a string. */
function isCheckpointReport(report) {
  return (
    isReportObject(report) &&
    ["conclusion", "blockers", "deferred"].every(
      (key) => report[key] === undefined || report[key] === null || typeof report[key] === "string",
    )
  );
}

/**
 * Reads the latest child report for each role from transcript result events. The latest event
 * supplies the overall latest report (ADR 0255).
 * @param {object[] | undefined} events
 */
function childReportsFromEvents(events) {
  const byRole = {};
  let latest = null;
  const list = Array.isArray(events) ? events : [];
  for (let index = list.length - 1; index >= 0; index--) {
    const event = list[index];
    if (event?.type !== "result" || (event.role !== "worker" && event.role !== "reviewer")) {
      continue;
    }
    if (event.result?.status !== "ok" || !isReportObject(event.result.report)) {
      continue;
    }
    const entry = {
      report: event.result.report,
      at: typeof event.at === "string" ? event.at : null,
      order: index,
    };
    if (!byRole[event.role]) {
      byRole[event.role] = entry;
    }
    latest ??= entry;
  }
  return { byRole, latest };
}

/**
 * Returns the latest parsed child report in the transcript, or null. The latest result event wins,
 * and role records order the reports of a transcript with no child result event (ADR 0255).
 * @param {{ events?: object[], roles?: object }} transcript
 * @returns {object | null}
 */
export function latestChildReportFromTranscript(transcript) {
  const { latest } = childReportsFromEvents(transcript?.events);
  if (latest) {
    return latest.report;
  }
  const candidates = ["worker", "reviewer"]
    .map((role) => ({
      report: transcript?.roles?.[role]?.lastReport,
      at: transcript?.roles?.[role]?.lastReportAt,
      order: transcript?.roles?.[role]?.lastReportOrder,
    }))
    .filter((entry) => isReportObject(entry.report));
  if (candidates.length === 0) {
    return null;
  }
  const timed = candidates.filter((entry) => typeof entry.at === "string" && entry.at !== "");
  if (timed.length > 0) {
    return timed
      .sort((left, right) => {
        const byTime = left.at.localeCompare(right.at);
        if (byTime !== 0) return byTime;
        const leftOrder = Number.isSafeInteger(left.order) ? left.order : -1;
        const rightOrder = Number.isSafeInteger(right.order) ? right.order : -1;
        return leftOrder - rightOrder;
      })
      .at(-1).report;
  }
  const ordered = candidates.filter((entry) => Number.isSafeInteger(entry.order));
  if (ordered.length > 0) {
    return ordered.sort((left, right) => left.order - right.order).at(-1).report;
  }
  return candidates[0].report;
}

/**
 * The worker turn of a main work tree stop that no orchestrator action followed, or null
 * (ADR 0405). The answer also holds the pull request records of that turn.
 * @param {{ events?: object[] }} transcript
 */
export function stoppedTurnFromTranscript(transcript) {
  const event = mainWorkTreeStopEvent(transcript, "action");
  if (event === null) return null;
  const after = transcript.events.slice(transcript.events.indexOf(event) + 1);
  // A restored record names the pull request of an earlier turn.
  const recorded = (type) =>
    after.find((entry) => entry?.type === type && entry.restored !== true)?.pr ?? null;
  return {
    result: event.result,
    taskIssueChanged: event.taskIssueChanged ?? null,
    declaredPr: recorded("pr-declared"),
    undeclaredPr: recorded("pr-undeclared"),
  };
}

/**
 * The events that carry an undelivered stopped result into another transcript. They end at the
 * boundary of the earlier run, so the stop reads as answered and the result as due (ADR 0405).
 * @param {{ events?: object[] }} transcript
 * @returns {object[]}
 */
export function stoppedTurnEvents(transcript) {
  const event = mainWorkTreeStopEvent(transcript, "action");
  if (event === null) return [];
  const after = transcript.events.slice(transcript.events.indexOf(event) + 1);
  const events = [
    event,
    ...after.filter((entry) => ["pr-declared", "pr-undeclared"].includes(entry?.type)),
  ];
  const carried = [];
  carryEarlierEvents(carried, { ...transcript, events });
  return carried;
}

/**
 * Returns the latest parsed worker report in the transcript, or null. The later of a worker result
 * event and a carried `worker-report` event wins, and the worker role record supplies a transcript
 * with neither. An invalid report counts as no report (ADR 0325).
 * @param {{ events?: object[], roles?: object }} transcript
 * @returns {object | null}
 */
export function latestWorkerReportFromTranscript(transcript) {
  const events = Array.isArray(transcript?.events) ? transcript.events : [];
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    let report = null;
    if (event?.type === "worker-report") {
      report = event.report;
    } else if (
      event?.type === "result" &&
      event.role === "worker" &&
      event.result?.status === "ok"
    ) {
      report = event.result.report;
    }
    if (isCheckpointReport(report)) return report;
  }
  const record = transcript?.roles?.worker?.lastReport;
  return isCheckpointReport(record) ? record : null;
}

/**
 * The reviewer sandbox mode that the earlier run recorded in the transcript `options`. A transcript
 * from before ADR 0038 has none: it gets `workspace-write` when it holds the legacy
 * `reviewerWorkspaceWrite: true` and `read-only` otherwise, never `none`.
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {"none" | "read-only" | "workspace-write"}
 */
export function earlierReviewerSandbox(transcript, path) {
  const mode = recordedReviewerSandbox(
    transcript.options?.reviewerSandbox,
    transcript.options?.reviewerWorkspaceWrite,
  );
  if (mode === null) {
    throw new Error(`--continue-from ${path} has an invalid reviewerSandbox option.`);
  }
  return mode;
}

/**
 * Whether the earlier transcript's final attempt ended in a provider-safety refusal and the
 * reviewer CLI changes. This is the only continuation case that may drop a Codex containment.
 */
export function reviewerCliChangeAfterRefusal(earlier, nextKind) {
  return (
    reviewerRefusalFromData(earlier) === "provider-safety" &&
    normalizeAgent(earlier.roles.reviewer.kind) !== normalizeAgent(nextKind)
  );
}

/**
 * The reviewer sandbox mode of a continuation, or a refusal. A Codex target keeps the earlier
 * mode (ADR 0038 decision 6). A non-Codex target refuses a stored `read-only` or
 * `workspace-write` mode with a usage error that names `--reviewer-sandbox` (ADR 0183 decision 2,
 * ADR 0219), and clears a stored `none` mode.
 * @param {{ earlier: object, nextKind: string, requested: string | null, path: string }} options
 * @returns {"none" | "read-only" | "workspace-write" | null}
 */
export function resolveReviewerSandbox({ earlier, nextKind, requested, path }) {
  const held = earlierReviewerSandbox(earlier, path);
  const earlierKind = normalizeAgent(earlier.roles.reviewer.kind);
  const stored =
    earlier.options?.reviewerSandbox !== undefined ||
    earlier.options?.reviewerWorkspaceWrite !== undefined;
  // A non-Codex earlier run never had a sandbox, so its absent field is not the legacy mode.
  const heldSandbox = earlierKind === "codex" || stored ? held : null;
  if (normalizeAgent(nextKind) === "codex") {
    if (requested !== null && requested !== held) {
      throw new Error(
        `--reviewer-sandbox cannot be changed by --continue-from (the earlier run held: ${held}).`,
      );
    }
    return held;
  }
  // Only the provider-safety continuation exception may drop a containment. Every other
  // continuation keeps the role check and its exit 1.
  if (reviewerCliChangeAfterRefusal(earlier, nextKind)) {
    const refusal = reviewerSandboxError(
      heldSandbox === "none" ? null : heldSandbox,
      normalizeAgent(nextKind),
    );
    if (refusal) throw Object.assign(new Error(refusal), { usage: true });
  }
  return null;
}

/**
 * The report format that the earlier run recorded in the transcript `options`. A `markdown`
 * transcript, and a transcript with no stored format, are refused with the format named, because
 * no stored format reads as `markdown`.
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {"json"}
 */
export function earlierReportFormat(transcript, path) {
  const format = transcript.options?.reportFormat;
  if (format === undefined || format === null || format === "markdown") {
    throw new Error(
      `--continue-from ${path} has a markdown reportFormat option: a markdown transcript cannot be continued.`,
    );
  }
  if (!REPORT_FORMATS.includes(format)) {
    throw new Error(
      `--continue-from ${path} has an invalid reportFormat option: ${JSON.stringify(format)}.`,
    );
  }
  return format;
}

/**
 * The report format of a continued run. A different explicit value keeps the change refusal.
 * @param {"json"} held the format that the earlier run recorded
 * @param {"json" | null} requested the format that the new call named
 * @returns {"json"}
 */
export function resolveReportFormat(held, requested) {
  if (requested !== null && requested !== held) {
    throw new Error(
      `--report-format cannot be changed by --continue-from (the earlier run held: ${held}).`,
    );
  }
  return held;
}

/**
 * The worker shell policy that the earlier run recorded in the transcript `options`. A transcript
 * from before the option existed reads as off (ADR 0247).
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {boolean}
 */
export function earlierWorkerNoShell(transcript, path) {
  const held = transcript.options?.workerNoShell;
  if (held === undefined || held === null) {
    return false;
  }
  if (typeof held !== "boolean") {
    throw new Error(
      `--continue-from ${path} has an invalid workerNoShell option: ${JSON.stringify(held)}.`,
    );
  }
  return held;
}

/**
 * The worker shell policy of a continued run. An omitted flag keeps the policy that the earlier run
 * stored, and an explicit flag on a run that stored none is a change (ADR 0247).
 * @param {boolean} held the policy that the earlier run recorded
 * @param {boolean} requested whether the new call names the flag
 * @returns {boolean}
 */
export function resolveWorkerNoShell(held, requested) {
  if (requested && !held) {
    throw new Error(
      `--worker-no-shell cannot be changed by --continue-from (the earlier run held: ${held}).`,
    );
  }
  return held || requested;
}

/**
 * The worker browser policy that the earlier run recorded in the transcript `options`. A transcript
 * from before the option existed reads as off (ADR 0249).
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {boolean}
 */
export function earlierWorkerNoBrowser(transcript, path) {
  const held = transcript.options?.workerNoBrowser;
  if (held === undefined || held === null) {
    return false;
  }
  if (typeof held !== "boolean") {
    throw new Error(
      `--continue-from ${path} has an invalid workerNoBrowser option: ${JSON.stringify(held)}.`,
    );
  }
  return held;
}

/**
 * The worker browser policy of a continued run. An omitted flag keeps the policy that the earlier
 * run stored, and an explicit flag on a run that stored none is a change (ADR 0249).
 * @param {boolean} held the policy that the earlier run recorded
 * @param {boolean} requested whether the new call names the flag
 * @returns {boolean}
 */
export function resolveWorkerNoBrowser(held, requested) {
  if (requested && !held) {
    throw new Error(
      `--worker-no-browser cannot be changed by --continue-from (the earlier run held: ${held}).`,
    );
  }
  return held || requested;
}

/**
 * The isolation list that the earlier run recorded in the transcript `options`. A transcript from
 * before the option reads as none; a malformed stored value throws (ADR 0392).
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {string[]}
 */
export function earlierIsolateRoles(transcript, path) {
  const held = transcript.options?.isolateRoles;
  if (held === undefined) return [];
  try {
    return normalizeStoredIsolateRoles(held);
  } catch {
    throw new Error(
      `--continue-from ${path} has an invalid isolateRoles option: ${JSON.stringify(held)}.`,
    );
  }
}

/**
 * The isolation list of a continued run. An omitted flag keeps the stored list, an equal normalized
 * list is accepted, and any other list is refused in both directions (ADR 0392).
 * @param {string[]} held the normalized list that the earlier run recorded
 * @param {string[]} requested the normalized list that the new call named, empty when omitted
 * @returns {string[]}
 */
export function resolveIsolateRoles(held, requested) {
  if (requested.length > 0 && JSON.stringify(requested) !== JSON.stringify(held)) {
    throw new Error(
      `--isolate-roles cannot be changed by --continue-from (the earlier run held: ${JSON.stringify(held)}).`,
    );
  }
  return held;
}

/**
 * The startup file guard state that the earlier run recorded in its transcript (ADR 0317).
 * Absent or null returns null; a malformed field throws so a recorded refusal is never dropped.
 * @param {{ startupFileGuard?: unknown }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {object | null}
 */
export function earlierStartupFileGuard(transcript, path) {
  return validateStartupFileGuard(transcript.startupFileGuard, `--continue-from ${path}`);
}

/**
 * The session prompt-byte bound that the earlier run recorded in its transcript options. A
 * transcript from before the flag has none and reads as off (ADR 0255).
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {number | null}
 */
export function earlierSessionPromptBytes(transcript, path) {
  const held = transcript.options?.sessionPromptBytes;
  if (held === undefined || held === null) {
    return null;
  }
  if (!Number.isSafeInteger(held) || held < 1) {
    throw new Error(
      `--continue-from ${path} has an invalid sessionPromptBytes option: ${JSON.stringify(held)}.`,
    );
  }
  return held;
}

/**
 * The context limit that the earlier run recorded in its transcript options (ADR 0414). The result
 * is null for a transcript from before the flag, which takes the default.
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {{ tokens: number | "off", named: boolean } | null}
 */
export function earlierContextLimit(transcript, path) {
  const held = transcript.options?.contextLimit;
  if (held === undefined) return null;
  if (!isContextLimit(held)) {
    throw new Error(
      `--continue-from ${path} has an invalid contextLimit option: ${JSON.stringify(held)}.`,
    );
  }
  return held;
}

/**
 * The loop mode that the earlier run recorded in the transcript `options`. A transcript from
 * a run that named no mode has none and reads as null.
 * @param {{ options?: object }} transcript
 * @param {string} path the transcript path, for the refusal text
 * @returns {string | null}
 */
export function earlierMode(transcript, path) {
  const held = transcript.options?.mode;
  if (held === undefined || held === null) {
    return null;
  }
  if (!MODES.has(held)) {
    throw new Error(`--continue-from ${path} has an invalid mode option: ${JSON.stringify(held)}.`);
  }
  return held;
}

/**
 * The loop mode of a continued run. An omitted flag keeps the recorded mode, and a flag that
 * names another mode, or any mode when the earlier run recorded none, is refused naming both.
 * @param {string | null} held the mode that the earlier run recorded
 * @param {string | null} requested the mode that the new call named
 * @returns {string | null}
 */
export function resolveMode(held, requested) {
  if (requested !== null && requested !== held) {
    throw new Error(
      `--mode ${requested} cannot be changed by --continue-from (the earlier run held: ${held ?? "none"}).`,
    );
  }
  return held;
}
/**
 * The session prompt-byte bound of a continued run. An omitted flag keeps the held value and a
 * changed explicit value is refused (ADR 0255).
 * @param {number | null} held the bound that the earlier run recorded
 * @param {number | null} requested the bound that the new call named
 * @returns {number | null}
 */
export function resolveSessionPromptBytes(held, requested) {
  if (requested !== null && requested !== held) {
    throw new Error(
      `--session-prompt-bytes cannot be changed by --continue-from (the earlier run held: ${held ?? "off"}).`,
    );
  }
  return held;
}

/**
 * Gives a claude role the pre-assigned id that a crashed run saved outside the work tree. The
 * record is untrusted: it applies only when it binds to this transcript state, work tree, and run, the
 * role is a claude role with no id, and the id stays unconfirmed, so the ownership check of the
 * adapter always runs before the id resumes (ADR 0027).
 */
async function applySessionRecord(path, bytes, transcript) {
  const record = await readSessionRecord(path, {
    digest: sha256(bytes),
    cwd: transcript.cwd,
    runNonce: transcript.runNonce,
  });
  const earlier = record && transcript.roles[record.role];
  if (earlier?.kind === "claude" && earlier.sessionId === null) {
    transcript.roles[record.role] = {
      ...earlier,
      sessionId: record.sessionId,
      sessionUnconfirmed: true,
      ...(record.pendingFullRules === true ? { pendingFullRules: true } : {}),
      ...(record.compactedInstructionsPending === true
        ? { compactedInstructionsPending: true }
        : {}),
      ...(record.sessionPromptBytes === undefined
        ? {}
        : { sessionPromptBytes: record.sessionPromptBytes }),
    };
  }
}

/**
 * Clears every session-bound field of a role that a model or CLI change starts in a new session.
 * The role keeps its kind, model, and effort; the caller sets any new values.
 * @param {object} role role state to clear
 */
export function clearChangedRoleSession(role) {
  role.sessionId = null;
  delete role.sessionUnconfirmed;
  delete role.conversationReplaced;
  delete role.pendingFullRules;
  delete role.compactedInstructionsPending;
  delete role.bodyEditRulesPending;
  delete role.timeoutWorkerNotePending;
  delete role.taskSentTo;
  delete role.resolvedModel;
  delete role.resolvedModelSource;
  delete role.sessionPromptBytes;
  delete role.lastReport;
  delete role.lastReportAt;
}

/**
 * Copies the earlier session ids onto the new roles after checking that each session can resume.
 * The role kind, recorded model, recorded effort, and work tree must equal the earlier run's.
 * A session id is valid only for the CLI that created it, and a provider keeps a session per
 * project directory. Model and effort compare exactly, so an omitted value matches only an omitted
 * value, with two exceptions: when the earlier transcript's final child turn is a provider-safety
 * refusal, the reviewer may change CLI or model, with its effort, and starts a new session
 * (ADR 0183, ADR 0219); when the latest worker turn is a failed turn with `refusedModel` or
 * `transient: "no-route"`, the worker may change model, with the same CLI and effort, and starts a
 * new session (ADR 0274, ADR 0276). An
 * effort-only change stays refused. The resolved model and its source carry over, and `verifyResolvedModels` compares the
 * model with the current default. A role that never ran keeps a null id and starts a new session,
 * and a throw changes no role.
 * @param {object} roles new run roles keyed by role name; mutated on success
 * @param {{ cwd: string, roles: object, events?: object[] }} earlier
 * @param {string} cwd
 * @returns {{ modelChanges?: object[], cliChanges?: object[] } | null} the records of an allowed
 *   reviewer change, or null
 */
export function restoreSessions(roles, earlier, cwd) {
  if (earlier.cwd !== cwd) {
    throw new Error(
      `--continue-from: the earlier run used --cwd ${earlier.cwd}, not ${cwd}. A session resumes only in the work tree that created it.`,
    );
  }
  const afterRefusal = reviewerRefusalFromData(earlier) === "provider-safety";
  const afterWorkerRefusal =
    latestWorkerRefusedModelFromData(earlier) !== null ||
    latestWorkerNoRouteFromData(earlier) ||
    latestWorkerRateLimitedFromData(earlier);
  const changes = {};
  const at = new Date().toISOString();
  const changedRoles = new Set();
  for (const role of ROLE_KINDS) {
    const before = earlier.roles[role];
    const now = roles[role];
    const kindChanged = normalizeAgent(before.kind) !== normalizeAgent(now.kind);
    const modelChanged = (before.model ?? null) !== (now.model ?? null);
    const effortChanged = (before.effort ?? null) !== (now.effort ?? null);
    // An effort-only change is refused even after a refusal: the same CLI and model would
    // receive the same prompt. The reviewer exception covers a CLI or model change, which may
    // carry a new effort. The worker exception covers only a changed model, with the same CLI and
    // effort.
    const allowed =
      (role === "reviewer" && afterRefusal && (kindChanged || modelChanged)) ||
      (role === "worker" && afterWorkerRefusal && !kindChanged && modelChanged && !effortChanged);
    if (kindChanged && !allowed) {
      throw new Error(
        `--continue-from: ${role} was ${before.kind} in the earlier run, not ${now.kind}. A session id is valid only for the CLI that created it.`,
      );
    }
    for (const field of ["model", "effort"]) {
      if ((before[field] ?? null) !== (now[field] ?? null) && !allowed) {
        throw new Error(
          `--continue-from: ${role} ${field} was ${describe(before[field])} in the earlier run, not ${describe(now[field])}.`,
        );
      }
    }
    if (allowed) {
      recordCliChange(changes, role, before.kind, now.kind, at);
      recordModelChange(changes, role, before.model ?? null, now.model ?? null, at);
      changedRoles.add(role);
    }
  }
  const eventReports = childReportsFromEvents(earlier.events).byRole;
  for (const role of ROLE_KINDS) {
    // The record of a `report: null` turn, or the explicit null. No key means unknown (issue #2720).
    roles[role].followUp = earlier.roles[role].followUp;
    // A changed reviewer or worker starts a new session, so no id, mark, task record, or resolved
    // model of the refused CLI reaches it.
    if (changedRoles.has(role)) {
      clearChangedRoleSession(roles[role]);
      continue;
    }
    roles[role].sessionId = earlier.roles[role].sessionId;
    // An id that no CLI output confirmed keeps its mark, so the adapter verifies its owner.
    if (earlier.roles[role].sessionUnconfirmed === true && roles[role].sessionId !== null) {
      roles[role].sessionUnconfirmed = true;
    }
    // A replaced conversation or a failed full turn keeps the full rule set pending. The
    // orchestrator has no full rule set, so only its replaced mark carries (ADR 0325).
    if (role === "orchestrator") {
      if (earlier.roles[role].conversationReplaced === true && roles[role].sessionId !== null) {
        roles[role].conversationReplaced = true;
      }
      if (
        earlier.roles[role].compactedInstructionsPending === true &&
        roles[role].sessionId !== null
      ) {
        roles[role].compactedInstructionsPending = true;
      }
    } else if (roles[role].sessionId !== null) {
      if (earlier.roles[role].conversationReplaced === true) {
        roles[role].conversationReplaced = true;
      }
      if (earlier.roles[role].pendingFullRules === true) {
        roles[role].pendingFullRules = true;
      }
    }
    // The reviewer turn checks the reviewed mark against its session and its record (ADR 0416).
    if (role === "reviewer" && earlier.roles[role].reviewedMark !== undefined) {
      roles[role].reviewedMark = earlier.roles[role].reviewedMark;
    }
    // The worker body-edit mark belongs to the session it names, so it carries over only with
    // that session id. The reviewer and orchestrator never carry it.
    if (
      role === "worker" &&
      earlier.roles[role].bodyEditRulesPending === true &&
      roles[role].sessionId !== null
    ) {
      roles[role].bodyEditRulesPending = true;
    }
    // The task record names a conversation, so it carries over only with the session id it names.
    if (
      roles[role].sessionId !== null &&
      earlier.roles[role].taskSentTo === roles[role].sessionId
    ) {
      roles[role].taskSentTo = roles[role].sessionId;
    }
    // The pending timeout note belongs to the next worker turn, even when that turn starts a new
    // session with no id yet. A continuation carries the mark so the first worker turn gets it.
    if (role === "worker" && earlier.roles[role].timeoutWorkerNotePending === true) {
      roles[role].timeoutWorkerNotePending = true;
    } else {
      delete roles[role].timeoutWorkerNotePending;
    }
    const listed = earlier.roles[role].museListedModels;
    if (
      Array.isArray(listed) &&
      listed.every((value) => typeof value === "string" && value !== "")
    ) {
      roles[role].museListedModels = [...listed];
    }
    // A model id or null (unresolved) carries over; an absent or malformed value is "not reported".
    const resolved = earlier.roles[role].resolvedModel;
    if (resolved === null || (typeof resolved === "string" && resolved)) {
      roles[role].resolvedModel = resolved;
      if (typeof resolved === "string") {
        const before = earlier.roles[role];
        if (Object.hasOwn(before, "resolvedModelSource")) {
          roles[role].resolvedModelSource = before.resolvedModelSource ?? null;
        }
      }
    }
    const promptBytes = earlier.roles[role].sessionPromptBytes;
    if (roles[role].sessionId !== null && Number.isSafeInteger(promptBytes) && promptBytes >= 0) {
      roles[role].sessionPromptBytes = promptBytes;
    } else {
      delete roles[role].sessionPromptBytes;
    }
    const eventReport = eventReports[role];
    const lastReport = eventReport?.report ?? earlier.roles[role].lastReport;
    const lastReportAt = eventReport?.at ?? earlier.roles[role].lastReportAt;
    const lastReportOrder = eventReport?.order ?? earlier.roles[role].lastReportOrder;
    if (isCheckpointReport(lastReport)) {
      roles[role].lastReport = lastReport;
      if (typeof lastReportAt === "string" && lastReportAt !== "") {
        roles[role].lastReportAt = lastReportAt;
      } else {
        delete roles[role].lastReportAt;
      }
      if (Number.isSafeInteger(lastReportOrder) && lastReportOrder >= 0) {
        roles[role].lastReportOrder = lastReportOrder;
      } else {
        delete roles[role].lastReportOrder;
      }
    } else {
      delete roles[role].lastReport;
      delete roles[role].lastReportAt;
      delete roles[role].lastReportOrder;
    }
  }
  return changes.modelChanges === undefined && changes.cliChanges === undefined ? null : changes;
}

/**
 * Refuses a continuation when the model a CLI resolves now differs from the one the earlier run
 * recorded in `resolvedModel` (ADR 0026). A recorded model id gets one probe turn in a new
 * session, and the probe sets `resolvedModel` and `initModel` on the state it receives. A Claude
 * worker record compares with the probe's `init` model when it exists, and with `resolvedModel`
 * otherwise. A Claude reviewer or orchestrator record compares with the probe's `resolvedModel`,
 * because that turn runs in plan mode. An old record with no source is accepted when the recorded
 * model equals the probe's `init` model, and any present source compares strictly. A probe that
 * names no model, or a recorded `null`, skips the comparison with a warning.
 * @param {object} roles new run roles after `restoreSessions`; not mutated
 * @param {{ probe: (state: object, role: string) => Promise<void> }} options
 */
// known-limit: each probe is a real model call.
export async function verifyResolvedModels(roles, { probe }) {
  for (const role of ROLE_KINDS) {
    const {
      kind,
      model,
      effort,
      resolvedModel: recorded,
      resolvedModelSource: source,
    } = roles[role];
    if (recorded === null) {
      logWarn(
        `--continue-from: the default-model check did not run for ${role} (${kind}), because the latest turn of the earlier run did not name one model.`,
      );
      continue;
    }
    if (typeof recorded !== "string" || !recorded) {
      if (agentHas(normalizeAgent(kind), "reportsResolvedModel")) {
        logWarn(
          `--continue-from: the default-model check did not run for ${role} (${kind}), because the earlier record has no resolved model.`,
        );
      } else {
        logInfo(
          `--continue-from: ${role} (${kind}) reports no resolved model, so a changed default model is not detected.`,
        );
      }
      continue;
    }
    const state = {
      kind,
      model,
      effort,
      sessionId: null,
      ...(Array.isArray(roles[role].museListedModels)
        ? { museListedModels: [...roles[role].museListedModels] }
        : {}),
    };
    logInfo(`--continue-from: probing the model that ${role} (${kind}) resolves now`);
    try {
      await probe(state, role);
    } catch (err) {
      if (isFatalTurnError(err)) {
        throw err;
      }
      throw new Error(`--continue-from: ${role} model probe failed: ${readableErrorText(err)}`);
    }
    const workerInit = normalizeAgent(kind) === "claude" && role === "worker";
    const probeModel =
      workerInit && typeof state.initModel === "string" && state.initModel
        ? state.initModel
        : state.resolvedModel;
    if (typeof state.resolvedModel !== "string" || !state.resolvedModel) {
      logWarn(
        `--continue-from: the default-model check did not run for ${role} (${kind}), because the probe did not name one model.`,
      );
    } else if (probeModel !== recorded) {
      const compatible = role !== "worker" && source === undefined && state.initModel === recorded;
      if (!compatible) {
        throw new Error(
          `--continue-from: ${role} resolved to ${JSON.stringify(recorded)} in the earlier run, not ${JSON.stringify(probeModel)}. The CLI default or alias changed, and a session continues under the model that created it. The model flags must equal the earlier run's, so a new --${role}-model value is refused too. Restore the earlier default in the CLI, or start a new run without --continue-from.`,
        );
      }
      logWarn(
        `--continue-from: ${role} (${kind}) recorded ${JSON.stringify(recorded)} from the init event, and the probe answered on ${JSON.stringify(state.resolvedModel)}. The comparison used the init model.`,
      );
    }
  }
}

function describe(value) {
  return value ? JSON.stringify(value) : "(omitted)";
}

/**
 * Appends the earlier run's events to `events`, then one `continued` event that
 * keeps the earlier outcome a same-path transcript rewrite replaces. A loop, not
 * an argument spread: a spread over a long event list throws RangeError, and the
 * list has no bound.
 * @param {object[]} events destination; mutated
 * @param {{ events?: object[], exitCode?: number, error?: string | null, options?: { maxSteps?: number } }} earlier
 */
export function carryEarlierEvents(events, earlier) {
  for (const event of earlier.events ?? []) {
    events.push(event);
  }
  events.push({
    type: "continued",
    earlier: {
      exitCode: earlier.exitCode ?? null,
      error: earlier.error ?? null,
      maxSteps: earlier.options?.maxSteps ?? null,
    },
    at: new Date().toISOString(),
  });
}
