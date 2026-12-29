// Per-kind capabilities of the agent adapters, kept apart from `src/agents/index.mjs` so
// `src/lib` can read them without loading every adapter. A new adapter kind needs one entry here.
// - `reportsResolvedModel`: the adapter output names the model the CLI resolved, so it sets
//   `state.resolvedModel` and `--continue-from` can compare it (ADR 0026). The others report no model.
// - `networkedReadOnly`: a read-only turn keeps shell network access. A reviewer turn on the CLI
//   can read the required checks with `gh pr checks`. A headless orchestrator turn reads the live
//   issue body and other GitHub facts itself. A `codex` turn in a sandboxed mode
//   (`read-only` or `workspace-write`) has the network of its shell commands blocked. An unknown
//   CLI is treated like a sandboxed one, because a wait it cannot perform costs a run.
// - `waitsForChecks`: the CLI can also run `role wait-checks`. A `copilot` turn refuses that
//   command with `Permission denied because no interactive user response was available` while
//   `gh pr checks` runs, so a `copilot` orchestrator cannot wait.
// - `reportsRefusedModel`: the adapter sets `refusedModel` on a turn whose terminal provider error
//   names a refused model, so a batch fallback worker model can replace it.
// - `reportsCompaction`: the adapter sets `conversationCompacted` when a turn compacted the
//   conversation, and `compactionUnknown` when its check could not complete (issue #2720). Without
//   it, no prompt text counts as held by an orchestrator conversation.
const AGENT_KINDS = {
  claude: {
    reportsResolvedModel: true,
    networkedReadOnly: true,
    waitsForChecks: true,
    reportsRefusedModel: false,
    reportsCompaction: true,
  },
  codex: {
    reportsResolvedModel: false,
    networkedReadOnly: false,
    waitsForChecks: false,
    reportsRefusedModel: true,
    reportsCompaction: true,
  },
  agy: {
    reportsResolvedModel: false,
    networkedReadOnly: true,
    waitsForChecks: true,
    reportsRefusedModel: false,
    reportsCompaction: false,
  },
  opencode: {
    reportsResolvedModel: true,
    networkedReadOnly: true,
    waitsForChecks: true,
    reportsRefusedModel: true,
    reportsCompaction: true,
  },
  copilot: {
    reportsResolvedModel: true,
    networkedReadOnly: true,
    waitsForChecks: false,
    reportsRefusedModel: true,
    reportsCompaction: false,
  },
  muse: {
    reportsResolvedModel: true,
    networkedReadOnly: true,
    waitsForChecks: true,
    reportsRefusedModel: true,
    reportsCompaction: false,
  },
};

/** Alias names that a user may pass for an adapter kind, each mapped to that kind. */
export const AGENT_ALIASES = new Map([["antigravity", "agy"]]);

/** Maps an alias in `AGENT_ALIASES` to its adapter kind and keeps any other kind. */
export function normalizeAgent(kind) {
  return AGENT_ALIASES.get(kind) ?? kind;
}

/** Reports whether the exact `kind` (no alias mapping) has `capability`; false for an unknown kind. */
export function agentHas(kind, capability) {
  return Object.hasOwn(AGENT_KINDS, kind) && AGENT_KINDS[kind][capability];
}

/**
 * Returns the comparison key of one model for a CLI kind. OpenCode drops the #variant suffix, so
 * p/m#high and p/m name the same model; every other CLI compares the exact string.
 * @param {string | null | undefined} kind the CLI kind or alias
 * @param {string | null | undefined} model the model value
 * @returns {string | null | undefined}
 */
export function modelComparisonKey(kind, model) {
  if (typeof model !== "string" || normalizeAgent(kind) !== "opencode") return model;
  const hash = model.indexOf("#");
  return hash === -1 ? model : model.slice(0, hash);
}

/**
 * Reports whether two model values name the same model for a CLI kind, using the shared comparison
 * key. Non-string values compare by strict equality.
 */
export function sameModel(kind, left, right) {
  if (typeof left !== "string" || typeof right !== "string") return left === right;
  return modelComparisonKey(kind, left) === modelComparisonKey(kind, right);
}
