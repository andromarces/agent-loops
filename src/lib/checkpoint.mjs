import { errorLine, readProp } from "./error-message.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";
import { reviewedState, snapshot } from "./snapshot.mjs";

/**
 * Keeps the three report labels that a context checkpoint carries. A null report stays null.
 * The text gets `redactAndClean`, and no path shortening exists in the role envelope.
 * @param {object | null} report parsed child report
 */
export function checkpointReport(report) {
  if (!report || typeof report !== "object") {
    return null;
  }
  const clean = (value) => (typeof value === "string" ? redactAndClean(value) : (value ?? null));
  return {
    conclusion: clean(report.conclusion),
    blockers: clean(report.blockers),
    deferred: clean(report.deferred),
  };
}

/**
 * Reads the work tree head and clean state and builds a fresh-session checkpoint. A failed work
 * tree read warns and records no work tree, while a cancel propagates (ADR 0255).
 * @param {{ cwd: string, signal?: AbortSignal, report: object | null, stepsUsed: number, maxSteps: number | null, roleName?: string }} options
 */
export async function readCheckpoint({
  cwd,
  signal,
  report,
  stepsUsed,
  maxSteps,
  roleName = "role",
}) {
  let workTree = null;
  try {
    const { head, clean } = reviewedState(await snapshot(cwd, { signal }));
    workTree = { head, clean };
  } catch (err) {
    if (readProp(err, "isCanceled")) {
      throw err;
    }
    logWarn(`${roleName}: the checkpoint work tree read failed: ${errorLine(err)}`);
  }
  return {
    lastReport: checkpointReport(report),
    stepsUsed,
    maxSteps,
    workTree,
  };
}
