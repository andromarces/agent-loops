// What one headless orchestrator conversation is proven to hold, so a rule goes out once per
// conversation (issue #2720, ADR 0415).
import { agentHas } from "./agent-kinds.mjs";
import { isSha256Hex, sha256 } from "./hash.mjs";

/** Whether `value` has the shape of the recorded delivery state of one conversation. */
export function isDeliveredState(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.sessionId === "string" &&
    [value.instructions, value.task].every((digest) => digest === null || isSha256Hex(digest)) &&
    Array.isArray(value.rules) &&
    value.rules.every(isSha256Hex)
  );
}

/**
 * The delivery state of one run. It holds digests only: of the instructions, of the task, and of
 * the exact text of each field rule. A CLI with no compaction signal proves nothing, so it holds
 * nothing. `save` writes `orchestrator.delivered` and `createDelivery` removes it, so a transcript
 * written during the run claims no delivery.
 * @param {object | null} earlier the recorded state of the earlier run
 * @param {object} orchestrator the orchestrator role record
 */
export function createDelivery(earlier, orchestrator) {
  const supported = agentHas(orchestrator.kind, "reportsCompaction");
  let record = supported && isDeliveredState(earlier) ? earlier : null;
  delete orchestrator.delivered;
  const held = () =>
    record !== null && record.sessionId === orchestrator.sessionId ? record : null;
  return {
    supported,
    held,
    holds: (rule) => held()?.rules.includes(sha256(rule)) === true,
    clear() {
      record = null;
    },
    /**
     * Records one completed turn. A null `instructions` or `task` states that the turn carried none,
     * so the recorded digest stays, or stays null when none is proven.
     */
    confirm({ instructions = null, task = null, rules = [] }) {
      const before = held();
      const next = {
        sessionId: orchestrator.sessionId,
        instructions: instructions === null ? (before?.instructions ?? null) : sha256(instructions),
        task: task === null ? (before?.task ?? null) : sha256(task),
        rules: [...new Set([...(before?.rules ?? []), ...rules.map(sha256)])],
      };
      record = supported && isDeliveredState(next) ? next : null;
    },
    save() {
      if (record !== null) orchestrator.delivered = record;
    },
  };
}
