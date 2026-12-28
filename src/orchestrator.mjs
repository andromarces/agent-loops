import { validateAction } from "./contracts/orchestrator-action.mjs";
import { logWarn } from "./lib/log.mjs";
import { extractJsonObject } from "./lib/json.mjs";
import { repairPrompt } from "./prompts/orchestrator.mjs";

export class OrchestratorError extends Error {
  constructor(message) {
    super(message);
    this.name = "OrchestratorError";
  }
}

function parseAndValidate(rawResponse) {
  const extracted = extractJsonObject(rawResponse);
  if (!extracted.ok) {
    return { ok: false, error: extracted.error };
  }
  return validateAction(extracted.value);
}

/**
 * Runs one read-only orchestrator turn and returns the validated action. An invalid
 * reply gets one repair turn, and a second invalid reply throws `OrchestratorError`.
 * The orchestrator never edits: every turn passes `readOnly: true` to the agent.
 * `holdsWorkerResult` states that `prompt` carries a worker result. It reaches `agent.run` with the
 * first turn, and the repair turn passes false.
 * @param {{ agent: { run: Function }, state: object, prompt: string, holdsWorkerResult?: boolean, options?: { cwd?: string, timeout?: number | null, signal?: AbortSignal, mode?: string | null } }} params
 */
export async function decide({
  agent,
  state,
  prompt,
  holdsWorkerResult = false,
  holdsPromptReport = false,
  withInstructions = false,
  options = {},
}) {
  const { cwd, timeout, signal, mode = null, getExcerptDir = () => null } = options;

  async function executeTurn(turnPrompt, holdsResult, holdsReport, lead = false) {
    const excerptDir = getExcerptDir();
    return agent.run(state, turnPrompt, {
      cwd,
      readOnly: true,
      timeout,
      signal,
      holdsWorkerResult: holdsResult,
      holdsPromptReport: holdsReport,
      ...(lead ? { withInstructions: true } : {}),
      ...(excerptDir === null ? {} : { excerptDir }),
    });
  }

  const firstResponse = await executeTurn(
    prompt,
    holdsWorkerResult,
    holdsPromptReport,
    withInstructions,
  );
  const firstValidation = parseAndValidate(firstResponse);

  if (firstValidation.ok) {
    return firstValidation.value;
  }

  logWarn(`orchestrator action invalid; taking repair turn: ${firstValidation.error}`);
  const repair = repairPrompt(firstValidation.error, mode);
  const repairResponse = await executeTurn(repair, false, false);
  const repairValidation = parseAndValidate(repairResponse);

  if (repairValidation.ok) {
    return repairValidation.value;
  }

  throw new OrchestratorError(
    `Orchestrator returned a malformed action after one repair turn: ${repairValidation.error}`,
  );
}
