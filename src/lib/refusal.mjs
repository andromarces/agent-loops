// The runtime-owned reviewer refusal class that selects the batch fallback (ADR 0219).
import { isJsonObject } from "./json.mjs";

/**
 * The worker result event that stopped a run for a changed main work tree (ADR 0405), or null.
 * A later event of the `answeredBy` type answers the stop. `continued` marks a later run segment,
 * and `action` marks an orchestrator turn that held the result.
 * @param {unknown} data the parsed transcript
 * @param {"continued" | "action"} [answeredBy]
 * @returns {object | null}
 */
export function mainWorkTreeStopEvent(data, answeredBy = "continued") {
  const events = isJsonObject(data) && Array.isArray(data.events) ? data.events : [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === answeredBy) return null;
    if (events[index]?.mainWorkTreeStop === true) return events[index];
  }
  return null;
}

/**
 * Whether the final run ended aborted. A runtime main work tree stop counts, whatever exit code
 * followed its record. Otherwise the exit is 1 and the last non-gate event is the abort. A later
 * action, result, or continuation proves the run went past it.
 */
function finalRunAborted(data) {
  if (mainWorkTreeStopEvent(data) !== null) return true;
  if (data.exitCode !== 1) return false;
  let index = data.events.length - 1;
  while (index >= 0 && isJsonObject(data.events[index]) && data.events[index].type === "gate") {
    index -= 1;
  }
  const last = index < 0 ? null : data.events[index];
  return isJsonObject(last) && last.type === "action" && last.action?.action === "abort";
}

/**
 * The provider refusal of the last child turn in the final attempt segment, or null. The segment
 * starts after the last `continued` boundary, and the run must have ended aborted, so an earlier
 * refusal or one followed by a later child turn never selects a fallback. A final turn that is not
 * a reviewer refuses the selection.
 * @param {unknown} data the parsed transcript
 * @returns {string | null} the refusal class, or null
 */
export function reviewerRefusalFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return null;
  if (!finalRunAborted(data)) return null;
  let start = 0;
  for (let index = data.events.length - 1; index >= 0; index -= 1) {
    const event = data.events[index];
    if (isJsonObject(event) && event.type === "continued") {
      start = index + 1;
      break;
    }
  }
  for (let index = data.events.length - 1; index >= start; index -= 1) {
    const event = data.events[index];
    if (!isJsonObject(event) || event.type !== "result") continue;
    if (event.role !== "reviewer") return null;
    return event.result?.refusal === "provider-safety" ? "provider-safety" : null;
  }
  return null;
}

/**
 * The result of the latest worker turn in the whole transcript, or null. A worker invocation with
 * no later result is a later worker turn, such as a canceled turn, so it yields null too.
 * @param {object[]} events the transcript events
 */
function latestWorkerResult(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isJsonObject(event)) continue;
    if (event.type === "invocation" && event.role === "worker") return null;
    if (event.type === "result" && event.role === "worker") return event.result ?? null;
  }
  return null;
}

/**
 * The refused model of the latest worker turn in the whole transcript, or null. This is the
 * manual continuation condition: the latest worker invocation must have a failed result with
 * `refusedModel`, regardless of how the run ended. A later worker invocation with no result, or
 * a later worker result without the field, closes the exception.
 * @param {unknown} data the parsed transcript
 * @returns {string | null} the refused model, or null
 */
export function latestWorkerRefusedModelFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return null;
  const result = latestWorkerResult(data.events);
  if (result?.status !== "error" || typeof result.refusedModel !== "string") return null;
  return result.refusedModel === "" ? null : result.refusedModel;
}

/**
 * Whether the latest worker turn in the whole transcript failed with `transient: "no-route"`.
 * It opens the same manual continuation exception as `refusedModel`, and a later worker
 * invocation or result closes it.
 * @param {unknown} data the parsed transcript
 */
export function latestWorkerNoRouteFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return false;
  const result = latestWorkerResult(data.events);
  return result?.status === "error" && result.transient === "no-route";
}

/** The index where the final attempt segment starts, after the last `continued` boundary. */
function finalSegmentStart(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (isJsonObject(event) && event.type === "continued") return index + 1;
  }
  return 0;
}

/** The last result event of the segment that starts at `start`, or null. */
function lastResultInSegment(events, start) {
  for (let index = events.length - 1; index >= start; index -= 1) {
    const event = events[index];
    if (isJsonObject(event) && event.type === "result") return event;
  }
  return null;
}

/**
 * The refused worker model of the last child turn in the final attempt segment, or null. The
 * segment starts after the last `continued` boundary, and the run must have ended aborted, so an
 * earlier refusal or one followed by a later child turn never selects a model change. A final turn
 * that is not a failed worker turn with `refusedModel` refuses the selection.
 * @param {unknown} data the parsed transcript
 * @returns {string | null} the refused model, or null
 */
export function workerRefusedModelFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return null;
  if (!finalRunAborted(data)) return null;
  const event = lastResultInSegment(data.events, finalSegmentStart(data.events));
  if (event?.role !== "worker") return null;
  const result = event.result;
  if (result?.status !== "error" || typeof result.refusedModel !== "string") return null;
  return result.refusedModel === "" ? null : result.refusedModel;
}

/**
 * Whether the last child turn in the final attempt segment is a worker turn that failed with
 * `transient: "no-route"`. The segment and abort rule is the one of
 * `workerRefusedModelFromData`. This class records no refused model, because it does not prove a
 * retirement.
 * @param {unknown} data the parsed transcript
 */
export function workerNoRouteFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return false;
  if (!finalRunAborted(data)) return false;
  const event = lastResultInSegment(data.events, finalSegmentStart(data.events));
  if (event?.role !== "worker") return false;
  const result = event.result;
  return result?.status === "error" && result.transient === "no-route";
}

/**
 * Returns the valid reset time of one failed rate-limit worker result, or null. The result
 * needs `quotaExhausted: true` and an ISO UTC time.
 * @param {unknown} result the transcript result object
 * @returns {string | null} the ISO reset time, or null
 */
function rateLimitResetAtOf(result) {
  if (!isJsonObject(result) || result.status !== "error" || result.quotaExhausted !== true) {
    return null;
  }
  const resetAt = result.quotaResetAt;
  if (typeof resetAt !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(resetAt);
  if (match === null) return null;
  const time = Date.parse(resetAt);
  if (!Number.isFinite(time)) return null;
  const fraction = (match[7] ?? "").padEnd(3, "0");
  if (new Date(time).toISOString() !== `${resetAt.slice(0, 19)}.${fraction}Z`) return null;
  return resetAt;
}

/**
 * The ISO reset time of the final aborted worker turn with a valid rate-limit result, or null.
 * The segment and abort rule is the one of `workerRefusedModelFromData`.
 * @param {unknown} data the parsed transcript
 * @returns {string | null} the ISO reset time, or null
 */
export function workerRateLimitedResetAtFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return null;
  if (!finalRunAborted(data)) return null;
  const event = lastResultInSegment(data.events, finalSegmentStart(data.events));
  if (event?.role !== "worker") return null;
  return rateLimitResetAtOf(event.result);
}

/**
 * Whether the latest worker turn in the whole transcript failed with a valid rate-limit result.
 * It opens the manual continuation exception, and a later worker turn closes it.
 * @param {unknown} data the parsed transcript
 */
export function latestWorkerRateLimitedFromData(data) {
  if (!isJsonObject(data) || !Array.isArray(data.events)) return false;
  return rateLimitResetAtOf(latestWorkerResult(data.events)) !== null;
}
