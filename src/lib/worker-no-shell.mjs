// The refusal of `--worker-no-shell` that the role, headless, and batch parsers share.
// It reads the accepted worker CLIs from the adapter registry, so one list decides every parser.
import { noShellAgents } from "../agents/index.mjs";
import { normalizeAgent } from "./agent-kinds.mjs";

/**
 * The refusal of `--worker-no-shell` for a worker CLI that cannot enforce it, or null. Only a
 * CLI whose adapter denies the shell after a live probe is accepted (ADR 0243, ADR 0247, limit:
 * ADR 0404). A run without a worker has no turn for the flag to restrict.
 * @param {string | null} worker the `--worker` value of the call
 * @returns {string | null}
 */
export function workerNoShellRefusal(worker) {
  if (worker === null) {
    return "--worker-no-shell requires --worker: the flag restricts the worker CLI.";
  }
  const kind = normalizeAgent(worker);
  if (noShellAgents.has(kind)) {
    return null;
  }
  const supported = [...noShellAgents].map((name) => `--worker ${name}`).join(", ");
  return `--worker-no-shell is not supported for --worker ${worker}: no verified shell denial exists for ${kind}. Use ${supported}.`;
}
