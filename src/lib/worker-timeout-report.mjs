// The headless child to supervisor report of a worker timeout streak (ADR 0288). The batch child
// sends it on its Node IPC channel when one exists; a direct headless run sends nothing.
export const WORKER_TIMEOUT_REPORT_TYPE = "worker-timeouts";
export const WORKER_TIMEOUT_LIMIT = 2;

/**
 * Validates one IPC message from a spawned child. Returns the report for a well-formed message,
 * or null for any other shape, so the supervisor ignores malformed messages.
 * @param {unknown} message
 * @returns {{ count: number, fallbackWorkerModel: string | null } | null}
 */
export function parseWorkerTimeoutReport(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return null;
  const keys = Object.keys(message).sort();
  if (keys.join(",") !== "count,fallbackWorkerModel,type") return null;
  if (message.type !== WORKER_TIMEOUT_REPORT_TYPE) return null;
  if (!Number.isSafeInteger(message.count) || message.count < WORKER_TIMEOUT_LIMIT) return null;
  const { fallbackWorkerModel } = message;
  if (
    fallbackWorkerModel !== null &&
    (typeof fallbackWorkerModel !== "string" || fallbackWorkerModel === "")
  ) {
    return null;
  }
  return { count: message.count, fallbackWorkerModel };
}

/**
 * Sends one worker timeout report when the process has an IPC channel to its parent supervisor.
 * A missing, disconnected, or closing channel sends nothing and never throws. The channel is
 * unref'd so it never keeps the child alive.
 */
export function sendWorkerTimeoutReport({ count, fallbackWorkerModel }) {
  if (typeof process.send !== "function") return;
  try {
    process.channel?.unref?.();
  } catch {
    // A channel that is already gone needs no unref.
  }
  if (process.connected === false) return;
  try {
    process.send({ type: WORKER_TIMEOUT_REPORT_TYPE, count, fallbackWorkerModel }, () => {});
  } catch {
    // A closed channel ends only the report.
  }
}
