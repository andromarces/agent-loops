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
 * `holdsWorkerResult` marks a prompt that carries a worker result. A repair carries the flag when
 * it holds the stopped result for use in a replacement conversation.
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

  async function executeTurn(turnPrompt, holdsResult, holdsReport, extra = {}) {
    const excerptDir = getExcerptDir();
    return agent.run(state, turnPrompt, {
      cwd,
      readOnly: true,
      timeout,
      signal,
      holdsWorkerResult: holdsResult,
      holdsPromptReport: holdsReport,
      ...extra,
      ...(excerptDir === null ? {} : { excerptDir }),
    });
  }

  const firstResponse = await executeTurn(
    prompt,
    holdsWorkerResult,
    holdsPromptReport,
    withInstructions ? { withInstructions } : {},
  );
  const firstValidation = parseAndValidate(firstResponse);

  if (firstValidation.ok) {
    return firstValidation.value;
  }

  logWarn(`orchestrator action invalid; taking repair turn: ${firstValidation.error}`);
  const repair = repairPrompt(firstValidation.error, mode);
  // A turn with the instructions delivers a stopped result, so a repair that lands in another
  // conversation takes that result again (ADR 0405).
  const repairResponse = withInstructions
    ? await executeTurn(repair, holdsWorkerResult, holdsPromptReport, { held: prompt })
    : await executeTurn(repair, false, false);
  const repairValidation = parseAndValidate(repairResponse);

  if (repairValidation.ok) {
    return repairValidation.value;
  }

  throw new OrchestratorError(
    `Orchestrator returned a malformed action after one repair turn: ${repairValidation.error}`,
  );
}
