import { parseOutcomeRules, waitOutcomeRules } from "../src/prompts/wait-outcomes.mjs";

const head = "a".repeat(40);
const result = { status: "ok", head, timedOut: false, checks: [] };
const failed = [{ bucket: "fail" }];

// The envelope of each outcome. `allRun` states that the call had `--all`.
const OUTCOMES = {
  failure: { envelope: { ...result, checks: failed, prFailures: failed } },
  timeout: { envelope: { ...result, timedOut: true } },
  allTimeout: { envelope: { ...result, timedOut: true }, allRun: true },
  conflict: { envelope: { ...result, conflicting: true } },
  noRequiredChecks: { envelope: { ...result, noRequiredChecks: true } },
  noCheckSource: { envelope: { ...result, noCheckSource: true }, allRun: true },
  refusal: { envelope: { status: "error" }, sourceRefusal: true },
  error: { envelope: { status: "error" } },
  childExit: { envelope: { status: "error", childExitUnconfirmed: true } },
};

/**
 * A prompt followed by the rules that its wait command returns for the named outcome. A prompt with
 * no `--outcome-rules` command is returned unchanged.
 * @param {string} prompt
 * @param {keyof typeof OUTCOMES} name
 */
export function withOutcome(prompt, name) {
  const match = prompt.match(/--timeout (\d+) --outcome-rules (\S+?)(?=$|\s)/m);
  if (match === null) return prompt;
  const flag = parseOutcomeRules(match[2]);
  const { envelope, allRun = false, sourceRefusal = false } = OUTCOMES[name];
  const rules = waitOutcomeRules(envelope, {
    ...flag,
    allRun,
    sourceRefusal,
    bound: Number(match[1]),
  });
  return [prompt, ...rules].join("\n");
}

/** A prompt followed by the rules of each outcome that it can reach. Only for absence checks. */
export function withEveryOutcome(prompt) {
  const all = !/--outcome-rules \S+:none(?=$|\s)/m.test(prompt);
  const names = Object.keys(OUTCOMES).filter((name) => all || !OUTCOMES[name].allRun);
  return names.reduce((text, name) => {
    const added = withOutcome(prompt, name).slice(prompt.length);
    return text + added;
  }, prompt);
}
