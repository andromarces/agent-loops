// What one headless orchestrator conversation is proven to hold, so a rule goes out once per
// conversation (issue #2720, ADR 0415).
//
// A record is valid once. Its `claim` value must equal the one in the claim file of the
// conversation. Every run removes that file before its first send, so a second read of a
// transcript, a run that wrote no transcript, and a later run of the same conversation all leave an
// earlier record unusable.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentHas } from "./agent-kinds.mjs";
import { writeFileAtomic } from "./atomic-write.mjs";
import { readableErrorText } from "./error-message.mjs";
import { isSha256Hex, sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { sessionRecordsRoot } from "./session-record.mjs";

const claimFile = (sessionId) =>
  join(sessionRecordsRoot(), "delivery", sha256(sessionId).slice(0, 32));

// Removes the claim of one conversation and returns its value. Null means that no record of the
// conversation can be used.
async function takeClaim(sessionId) {
  const file = claimFile(sessionId);
  try {
    const claim = await readFile(file, "utf8");
    await unlink(file);
    return claim;
  } catch (err) {
    if (err.code !== "ENOENT") {
      logWarn(`orchestrator: the delivery claim was not read: ${readableErrorText(err)}`);
    }
    return null;
  }
}

/** Whether `value` has the shape of the recorded delivery state of one conversation. */
export function isDeliveredState(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.sessionId === "string" &&
    typeof value.claim === "string" &&
    [value.instructions, value.task].every((digest) => digest === null || isSha256Hex(digest)) &&
    Array.isArray(value.rules) &&
    value.rules.every(isSha256Hex)
  );
}

/**
 * The delivery state of one run. It holds digests only: of the instructions, of the task, and of
 * the exact text of each field rule. A CLI with no compaction signal proves nothing, so it holds
 * nothing. The call spends the claim of the conversation and removes `orchestrator.delivered`, so a
 * transcript written during the run claims no delivery. `save` writes a new claim and the record.
 * @param {object | null} earlier the recorded state of the earlier run
 * @param {object} orchestrator the orchestrator role record
 */
export async function createDelivery(earlier, orchestrator) {
  const supported = agentHas(orchestrator.kind, "reportsCompaction");
  const claim = orchestrator.sessionId ? await takeClaim(orchestrator.sessionId) : null;
  let record = supported && isDeliveredState(earlier) && earlier.claim === claim ? earlier : null;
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
      record = supported && next.sessionId ? next : null;
    },
    async save() {
      if (record === null) return;
      const file = claimFile(record.sessionId);
      const next = { ...record, claim: randomUUID() };
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFileAtomic(file, next.claim, { mode: 0o600 });
      } catch (err) {
        logWarn(`orchestrator: the delivery claim was not written: ${readableErrorText(err)}`);
        return;
      }
      orchestrator.delivered = next;
    },
  };
}
