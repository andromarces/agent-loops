import { errorLine, readProp } from "./error-message.mjs";
import { logWarn } from "./log.mjs";
import { limitCheckpointReport } from "./limits.mjs";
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
 * @param {{ cwd: string, signal?: AbortSignal, report: object | null, stepsUsed: number, maxSteps: number | null, roleName?: string, writeExcerpt?: Function, omitReport?: boolean }} options
 */
export async function readCheckpoint({
  cwd,
  signal,
  report,
  stepsUsed,
  maxSteps,
  roleName = "role",
  writeExcerpt = null,
  omitReport = false,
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
  if (omitReport) {
    return { stepsUsed, maxSteps, workTree };
  }
  const limited = await limitCheckpointReport({
    report: checkpointReport(report),
    writeExcerpt,
  });
  return {
    lastReport: limited.report,
    ...(limited.excerpt === null ? {} : { lastReportExcerpt: limited.excerpt }),
    stepsUsed,
    maxSteps,
    workTree,
  };
}
