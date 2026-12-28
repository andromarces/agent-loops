// What one headless orchestrator conversation is proven to hold, so a rule goes out once per
// conversation (issue #2720, ADR 0415).
//
// A record is valid once. Its `claim` value must equal the one in the claim file of the
// conversation. A run removes or empties that file before its first send, when it can. The record
// then fails on a second read of a transcript, or after a later run of the conversation.
//
// A claim file follows the placement rule of session records. A run writes and touches none inside
// the work tree. One small file for each conversation stays, as nothing prunes the session records.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, truncate, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentHas } from "./agent-kinds.mjs";
import { writeFileAtomic } from "./atomic-write.mjs";
import { readableErrorText } from "./error-message.mjs";
import { isSha256Hex, sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { isInsideByIdentity, sessionRecordsRoot } from "./session-record.mjs";
import { workTreeRoot } from "./snapshot.mjs";

const claimFile = (sessionId) =>
  join(sessionRecordsRoot(), "delivery", sha256(sessionId).slice(0, 32));

const claimWarning = (event, err) =>
  logWarn(`orchestrator: the delivery claim was not ${event}: ${readableErrorText(err)}`);

// Removes the claim of one conversation and returns its value. A null `claim` means that no record
// of the conversation can be used. A claim that cannot be removed is emptied, so no record matches
// it. `kept` then bars a new record of that conversation.
async function takeClaim(sessionId) {
  const file = claimFile(sessionId);
  let claim = null;
  try {
    claim = await readFile(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") claimWarning("read", err);
  }
  try {
    await unlink(file);
  } catch (err) {
    if (err.code !== "ENOENT") {
      await truncate(file).then(
        () => claimWarning("removed", err),
        (failure) => claimWarning("removed or emptied", failure),
      );
      return { claim: null, kept: true };
    }
  }
  return { claim, kept: false };
}

// Whether the claim of a conversation lies outside the work tree. A check that fails reads as inside.
async function claimOutsideWorkTree(cwd, sessionId) {
  try {
    return !(await isInsideByIdentity(await workTreeRoot(cwd), claimFile(sessionId)));
  } catch (err) {
    claimWarning("placed", err);
    return false;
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
 * nothing. The call spends a claim that lies outside the work tree. It removes
 * `orchestrator.delivered`, so a transcript written during the run claims no delivery. `save`
 * writes a new claim and the record, only for a run that saves a transcript (`persist`).
 * @param {object | null} earlier the recorded state of the earlier run
 * @param {object} orchestrator the orchestrator role record
 * @param {{ cwd: string, persist?: boolean }} options
 */
export async function createDelivery(earlier, orchestrator, { cwd, persist = false }) {
  const supported = agentHas(orchestrator.kind, "reportsCompaction");
  const started = orchestrator.sessionId;
  // The placement check comes first, so a claim folder inside the work tree is never touched.
  const spent =
    started && (await claimOutsideWorkTree(cwd, started))
      ? await takeClaim(started)
      : { claim: null, kept: false };
  let record =
    supported && isDeliveredState(earlier) && earlier.claim === spent.claim ? earlier : null;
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
      if (record === null || !persist) return;
      if (spent.kept && record.sessionId === started) return;
      if (!(await claimOutsideWorkTree(cwd, record.sessionId))) return;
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
