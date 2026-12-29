// The refusal of `--worker-no-browser` that the role, headless, and batch parsers share.
// It reads the accepted worker CLIs from the adapter registry, so one list decides every parser.
import { noBrowserAgents } from "../agents/index.mjs";
import { normalizeAgent } from "./agent-kinds.mjs";

/**
 * The refusal of `--worker-no-browser` for a worker CLI that cannot enforce it, or null. Only a
 * CLI whose adapter denies the browser tools after a live probe is accepted (ADR 0244, ADR 0249, limit:
 * ADR 0404). A run without a worker has no turn for the flag to restrict.
 * @param {string | null} worker the `--worker` value of the call
 * @returns {string | null}
 */
export function workerNoBrowserRefusal(worker) {
  if (worker === null) {
    return "--worker-no-browser requires --worker: the flag restricts the worker CLI.";
  }
  const kind = normalizeAgent(worker);
  if (noBrowserAgents.has(kind)) {
    return null;
  }
  const names = [...noBrowserAgents];
  const supported =
    names.length > 2 ? `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}` : names.join(" or ");
  return `--worker-no-browser is not supported for --worker ${worker}: no verified browser denial exists for ${kind}. Use --worker ${supported}.`;
}
