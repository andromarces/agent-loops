import { parseOutcomeRules, waitOutcomeRules } from "../src/prompts/wait-outcomes.mjs";

const head = "a".repeat(40);
const result = { status: "ok", head, timedOut: false, checks: [] };

// One envelope per outcome. `allRun` states that the call had `--all`.
const OUTCOMES = [
  { envelope: { ...result, checks: [{ bucket: "fail" }] } },
  { envelope: { ...result, timedOut: true } },
  { envelope: { ...result, timedOut: true }, allRun: true },
  { envelope: { ...result, conflicting: true } },
  { envelope: { ...result, noRequiredChecks: true } },
  { envelope: { ...result, noCheckSource: true }, allRun: true },
  { envelope: { status: "error" }, sourceRefusal: true },
  { envelope: { status: "error" } },
  { envelope: { status: "error", childExitUnconfirmed: true } },
];

/**
 * A prompt followed by every rule that its wait command can return, once each. A prompt with no
 * `--outcome-rules` command is returned unchanged.
 */
export function withOutcomeRules(prompt) {
  const match = prompt.match(/--timeout (\d+) --outcome-rules (\S+?)(?=$|\s)/m);
  if (match === null) return prompt;
  const flag = parseOutcomeRules(match[2]);
  // A prompt that names no --all command has no --all outcome.
  const rules = OUTCOMES.filter(({ allRun }) => flag.all || !allRun).flatMap(
    ({ envelope, allRun = false, sourceRefusal = false }) =>
      waitOutcomeRules(envelope, { ...flag, allRun, sourceRefusal, bound: Number(match[1]) }),
  );
  return [prompt, ...new Set(rules)].join("\n");
}
