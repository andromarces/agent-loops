/** The finish summary the gate tests send. */
export const SUMMARY = { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" };

/** A reviewer reply whose verdict accepts the reviewed state. */
export const REVIEW_ACCEPT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "the state passes.",
    why: "changes match the task.",
    blockers: "none.",
    checks: "npm test",
    verdict: "accept",
  }) +
  "\n```";

/** A reviewer reply whose verdict rejects the reviewed state. */
export const REVIEW_REJECT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "the state fails.",
    why: "the change is incomplete.",
    blockers: "none.",
    verdict: "reject",
  }) +
  "\n```";

/** Role state for a run whose orchestrator, worker, and reviewer use the `orch`, `work`, and `rev` adapters. */
export function gateRoles() {
  return {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
}
