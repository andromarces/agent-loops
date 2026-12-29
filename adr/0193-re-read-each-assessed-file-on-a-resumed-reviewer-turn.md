# 0193. Re-read each assessed file on a resumed reviewer turn

## Status

partially-superseded

Superseded by [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in part: decisions 1 and 2's rendering of a resumed reviewer prompt as the full prompt plus one paragraph. The re-read paragraph stays, and the first turn, missing-session rerun, and task-only turn stay in force.

Superseded by [ADR 0416](0416-read-again-only-the-changed-files-on-a-resumed-reviewer-turn.md) in part: decision 2 and the two Consequences bullets on reading and testing again. They are replaced only on a resumed turn that has a list of changed files. A resumed turn with no list keeps them. Decisions 3, 4, and 5 stay in force.

## Date

2026-12-03

## Context

A reviewer CLI can resume its stored session on a later turn. The resumed model then sees the conversation, including a file view from an earlier turn.

Issue #2139 reports that a Copilot reviewer accepted a defect on a later turn. The turn reused an earlier file view and did not read the changed file again.

The work tree can change between turns. A worker turn can fix or break a file after the reviewer last read it. The prompt carried no rule that named this change.

Every reviewer CLI takes the same prompt, so the rule belongs in `reviewerPrompt` in `src/prompts/reviewer.mjs`. A first turn carries no such rule. The prompt assumes that a first turn reads every file for the first time.

## Decision

1. **Add a `resumed` option.** `reviewerPrompt` takes `resumed`, default false. With false, the prompt is byte-identical to the prompt of origin/main.
2. **State the re-read rule in one paragraph.** With true, the prompt carries this paragraph before the review scope:

   > This turn continues an earlier review session, and the work tree can differ from what earlier turns saw. Read again from disk each file that you assess. Rely on no file view, diff, or test result from an earlier turn. Run the covering tests again, or name them as not run in Checks.

3. **Set the option from the session state.** In `src/child-turn.mjs`, the reviewer builder passes `resumed: role.sessionId !== null` at build time. A first turn holds no session id, so it carries no paragraph. A rerun after a missing session clears the id first, so it carries no paragraph. A stored id, a canceled-turn resume included, gives the paragraph.
4. **Keep the task-only turn plain.** The task-only reviewer turn of a replaced conversation keeps its prompt, which asks for the single word OK. It carries no re-read paragraph.
5. **Keep the audit prompt unchanged.** The audit reviewer prompt in `src/batch/audit.mjs` keeps its text.

## Consequences

- The prompt tells a resumed reviewer of every CLI to read each assessed file again. A stale view can hide a defect that a worker turn introduced.
- The prompt also tells a resumed reviewer to run the covering tests again, or to name them as not run in Checks.
- The prompt grows by four sentences on a resumed turn only. A first turn keeps the earlier text.
- Live model behavior is unverified until the Copilot rerun in issue #710.

## Alternatives

1. **Fix only the Copilot adapter.** Not taken. The stale view belongs to the resumed session of every CLI.
2. **Clear the session before every reviewer turn.** Not taken. The session carries the review history and the init task.
3. **Invalidate a file view in the runtime.** Not taken. The runtime cannot see what the model remembers.
4. **Repeat the rule on a first turn.** Not taken. A first turn starts without an earlier file view, so the extra text only widens the prompt.

## Authors

Andro Marces

## Links

- [Issue #2139](https://github.com/andromarces/agent-loops/issues/2139)
- [Pull request #2142](https://github.com/andromarces/agent-loops/pull/2142)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- Code: `src/prompts/reviewer.mjs`, `src/child-turn.mjs`
