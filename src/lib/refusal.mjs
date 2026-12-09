// The runtime-owned reviewer refusal class that selects the batch fallback (ADR 0219).
import { isJsonObject } from "./json.mjs";

/**
 * Whether the final run ended with the orchestrator abort. Only the last non-gate event counts, so
 * a later action, result, or continuation proves the run went past the abort.
 */
function finalRunAborted(data) {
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
