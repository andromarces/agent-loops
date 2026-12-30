import { runClaude } from "./claude.mjs";
import { runCodex } from "./codex.mjs";
import { runAgy } from "./agy.mjs";
import { readsStoredRules, runOpenCode } from "./opencode.mjs";
import { runCopilot } from "./copilot.mjs";
import { runMuse } from "./muse.mjs";
import { throwIfCanceled } from "./shared.mjs";
import { withTurnTmpdir } from "../lib/turn-tmpdir.mjs";
import { AGENT_ALIASES, normalizeAgent } from "../lib/agent-kinds.mjs";

export { normalizeAgent };

/**
 * Adapter registry. Each adapter implements `run(state, prompt, options) -> string`:
 * it runs one turn of the CLI and returns the response text, and it mutates
 * `state.sessionId` to hold the persistent session id used for resume.
 * An adapter may set `state.usage` for the turn it just completed; the runtime
 * consumes and removes it after every call. Adapters that expose no usage leave it unset.
 *
 * Other fields an adapter sets on `state`, which the runtime reads:
 * - `conversationReplaced`: a resume ran the turn in a new conversation.
 * - `conversationCompacted`: the turn compacted the role's own conversation. The runtime reads
 *   and clears it, and records it on the `invocation` event.
 * - `failedTurnSavedPrompt`: a failed full turn saved the prompt in the kept session.
 * - `sessionUnconfirmed`: the session id is not yet confirmed by CLI output.
 * - `shellDenied`: the turn reported a refused shell call or the denial text.
 * - `resolvedModel`: the model the CLI reported (see `reportsResolvedModel` in `src/lib/agent-kinds.mjs`, limits: ADR 0026).
 * - `resolvedModelSource`: the evidence that named a resolved model, `init` or `modelUsage`.
 * - `assistantMessages`: the separate assistant messages of the turn, set only when the caller
 *   passes `separateMessages: true` (the audit selection in `src/batch/audit.mjs` reads it).
 *
 * An adapter throws an error with `transient` set to a class name, `capacity` for a provider
 * capacity reply, `connection` for a dropped provider connection, or `no-route` for a provider
 * that reports no route to the model, when the provider is expected to clear the failure, so the
 * envelope names the class.
 * An adapter throws an error with `quotaExhausted` set to true, and no `transient`, when the CLI
 * account has no quota left.
 * An adapter throws an error with `sessionMissing` set when a resumed session no longer
 * exists, so the runtime reruns the turn as a first turn. The headless orchestrator reruns only
 * an error that also has `promptNotSent` set. Only the Claude adapter awaits
 * `options.onSessionAssigned(id)` before its CLI starts. Other adapters ignore that option. Every adapter
 * awaits `options.onTurnTmpdir(record)` once its private temporary directory exists, and calls
 * `options.onTurnChild(pid)` once its CLI has started: the Codex adapter itself, and `runAgent` and
 * the other adapters through `privateTmpdir`.
 *
 * An adapter with `privateTmpdir` set runs inside `runAgent` with a private temporary directory
 * when the runtime creates one. A turn whose directory creation fails runs in the inherited
 * directory (ADR 0068), unless the adapter stops it (ADR 0426). `runAgent` then sets
 * `options.tmpdirNotCreated`, because a kept `options.env` can name a directory of the caller.
 *
 * The adapter reads the child environment from `options.env`. A successful creation sets `TMPDIR`,
 * `TEMP`, and `TMP` there to the private directory. A failed creation keeps the `env` of the
 * caller, if any. A child with no `env` inherits the parent temporary directory. The adapter also
 * passes `options.onTurnChild` to `exec` as `onSpawn`. The Codex adapter has no flag, because it
 * creates its own directory (ADR 0047).
 *
 * An adapter whose `readsBeforePrompt(state, options)` is true starts a read first. It awaits
 * `options.onPromptStart()` after a passing read and before the prompt process. It sets
 * `promptNotSent` on every error from the read until it starts that process. A failed spawn of
 * that process needs no mark, because `childRan` detects it. A later process of a turn must let
 * no `ExecError` of a never-started process escape (ADR 0425 decision 8).
 */
export const defaultAgents = {
  claude: { run: runClaude, privateTmpdir: true },
  codex: { run: runCodex },
  agy: { run: runAgy, privateTmpdir: true },
  opencode: { run: runOpenCode, privateTmpdir: true, readsBeforePrompt: readsStoredRules },
  copilot: { run: runCopilot, privateTmpdir: true },
  muse: { run: runMuse, privateTmpdir: true },
};

export const supportedAgents = new Set([...Object.keys(defaultAgents), ...AGENT_ALIASES.keys()]);

/**
 * The worker CLIs whose adapter denies the built-in process-launch tools of a worker turn on a
 * `--worker-no-shell` run, through a flag or config that a live probe showed to be enforced
 * (ADR 0243, ADR 0245). Init refuses the flag for any other worker CLI.
 */
export const noShellAgents = new Set(["claude", "copilot", "opencode"]);

/**
 * The worker CLIs whose adapter denies the built-in browser tools of a worker turn on a
 * `--worker-no-browser` run, through a flag or config that a live probe showed to be enforced
 * (ADR 0244, ADR 0250). Init refuses the flag for any other worker CLI.
 */
export const noBrowserAgents = new Set(["claude", "copilot", "opencode"]);

/**
 * The CLIs whose adapter has a verified form of the per-role isolation flags of a `--isolate-roles`
 * run (ADR 0392). A named role on any other CLI is refused before any turn.
 */
export const isolateAgents = new Set(["claude"]);

/** Runs one turn on the adapter of `state.kind`, in a private temporary directory when the adapter asks for one and the runtime creates it. Throws an error with `isCanceled` when `options.signal` is aborted by the time the adapter returns. `onStart` runs right before the adapter, after every check of this function, except on a turn that reads first. `options.onTurnTmpdir` gets that `readsBeforePrompt` answer as its second argument. `onReturn` runs when the adapter has returned, before the cancel check. */
export async function runAgent(
  state,
  prompt,
  options = {},
  agents = defaultAgents,
  onReturn,
  onStart,
) {
  const kind = normalizeAgent(state.kind);
  const adapter = agents[kind];

  if (!adapter || typeof adapter.run !== "function") {
    throw new Error(`Unsupported agent: ${state.kind}`);
  }

  const readsFirst = adapter.readsBeforePrompt?.(state, options) === true;
  const run = (runOptions) => {
    if (!readsFirst) onStart?.();
    return adapter.run(state, prompt, runOptions);
  };
  const response = adapter.privateTmpdir
    ? await withTurnTmpdir(
        (env) => run({ ...options, ...(env ? { env } : { tmpdirNotCreated: true }) }),
        {
          onCreated: options.onTurnTmpdir && ((record) => options.onTurnTmpdir(record, readsFirst)),
          onTurnEvidence: options.onTurnEvidence,
        },
      )
    : await run(options);
  // The adapter returned, so the conversation has the prompt, whatever follows.
  onReturn?.();
  // A cancel can land after the child exits and before the adapter returns. The adapter then returns
  // a result, so one check here ends that turn as canceled for every adapter. The adapter has already
  // kept the id, the usage, and the replaced mark on `state`.
  throwIfCanceled(options.signal, kind);
  return response;
}
