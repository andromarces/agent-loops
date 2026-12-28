# Choose a worker by issue complexity

This optional example resolves up to five issues and chooses each first worker by complexity. It needs an [installed](install.md#install) `/agent-loop` skill for Claude Code, signed-in worker and reviewer CLIs, and `gh`.

1. Replace `<REPOSITORY_PATH>` and `<TRANSCRIPT_DIR>`. Leave the other placeholders for the session.
2. Start Claude Code with `claude --model opus --effort high`. Pasted text does not set the session effort.
3. Paste the whole block.

## Prompt

```text
/agent-loop
Resolve up to five issues of one repository with interactive `role` runs. Do not start a batch.
Run the selection and your decisions on Opus High.

Repository: <REPOSITORY_PATH>
Transcript directory: <TRANSCRIPT_DIR> (an absolute path outside every Git work tree)

Follow the `agent-loop` skill for everything except three things: the worker changes, the step budget, and the stops below.
This prompt wins on those three, but an owner stop and every safety stop of the skill come first.
Run each `agent-loop` command below the way the skill runs it.

Approval
- This prompt approves only the worker changes that it names.
- It approves no merge, no force-push, no batch, and no other CLI, model, or effort.
- Decide each task ambiguity yourself, without a question. Record the decision and the reason.

Selection, in this turn
- Read the open issues and the open pull requests. Change nothing.
- Select up to five actionable issues that have no open pull request.
- Classify each issue now. Use no separate classification turn.
- Simple needs clear acceptance criteria, a small known change area, and reliable verification.
- All other issues are complex. This includes doubt, cross-module changes, concurrency, migrations, security risk, and data-loss risk.
- Use labels and effort estimates only as hints.

Each loop
- Use one issue, one run, one work tree, and one pull request.
- Use `--mode work-first --max-steps 40`. Never extend the step budget.
- Use `--reviewer codex --reviewer-model gpt-6.2-sol --reviewer-effort high`.
- Create the transcript directory before the first dispatch.
- Pass `--transcript "<TRANSCRIPT_DIR>/issue-<NUMBER>.jsonl"` on every `role dispatch` of that loop.
- Never read a transcript.

First worker
- Simple (Free): `--worker opencode --worker-model "opencode/deepseek-v4.1-flash-free#high"`
- Complex (Sonnet): `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`
- Pass no `--worker-effort` with OpenCode or Antigravity.

Worker changes, and no others. Make one only with a step left.
- Free to Go, on a quota stop or two consecutive worker timeouts.
- Sonnet to Antigravity on a complex issue, on a quota stop or two consecutive worker timeouts.
- Go or Free to Sonnet, once, on a promotion condition that you confirm, with at least eight steps left.
- A promotion condition is a stall, or two consecutive timeouts on Go.
- Steps left are `maxSteps` minus `stepsUsed` of the latest envelope.
- A worker quota stop is `quotaExhausted: true`, or for Claude an explicit CLI usage-limit message in `error`.
- A timeout is an `error` that reads `worker timed out after <seconds> seconds`.
- Never read either one from `report` or `raw`.

Exceptions to the skill
- After a first worker timeout with a step left, dispatch the same worker again.
- A worker quota stop with a listed change to make does not end the loop.

Stop the loop
To stop the loop, ask the user nothing, and dispatch no turn only to clean up.
Run `agent-loop role abort --cwd "<WORK_TREE>" --reason "<REASON>"`.
Record the reason, and continue with the next issue.
Keep that work tree while it holds uncommitted or unpushed work.

Stop the loop only while its run is active, and only in these cases:
- A worker quota stop, a stall, or two consecutive worker timeouts leaves no listed change to make.
- The skill would change the worker, or ask the user for a worker or model change, and no listed change applies.
A refused start, a `halted` run, a provider-safety stop, an owner stop, and `mainWorkTreeChanged` stay with the skill.

Stall
- Two consecutive successful worker turns with no change, although edits were required.
- Or the same blocker after one clear correction.
- Judge it only after the report repair of the skill, and after you resolve each scope dispute.
- A report-only turn, or another turn that required no edit, never counts.
- New findings, blockers ruled out of scope, and external failures do not count.
- Confirm a stall yourself before you promote or stop for it.

Change the worker with this command:
`agent-loop role set-model --cwd "<WORK_TREE>" --parent-session "<SESSION_ID>" --user-approved <CHANGE_FLAGS>`
- To Go: `--worker-model "opencode-go/deepseek-v4.1-flash#high"`
- To Antigravity: `--worker agy --worker-model gemini-4-neon-high`
- To Sonnet: `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`

After a worker change
- Count timeouts and stalls anew.
- Give the worker a focused handoff: the goal, the open findings, and the current state.
- Tell the worker to read `git status` and `git diff` first. It keeps good work and may selectively revert broken worker edits.

Report
- Keep one record per loop, apart from the transcript.
- Each record holds complexity, rationale, worker routes, switch reasons, reviewer turn and reject counts, outcome, and ambiguity decisions.
- At the end, give every record, pull request, and transcript path.
```

## CLI limitations

Checked on 2026-12-28 with help text, source code, and fake CLIs. The versions were agent-loop 0.10.0, Claude Code 2.1.358, codex-cli 0.181.0-alpha.33, OpenCode v0.0.0-dev-1625, and Antigravity CLI 1.6.4. No model turn ran.

- A `role dispatch` envelope has no timeout field and no no-change field. Its `error` text names a timeout. `role wait-checks` has its own `timedOut` field.
- `quotaExhausted` comes from OpenCode and Antigravity. Claude Code and Codex set no quota field. This check did not observe the wording of a real Claude usage-limit error.
- agent-loop passes the OpenCode `#high` suffix to `--model` unchanged. It refuses the suffix together with `--worker-effort`. This check did not confirm that OpenCode applies `high` to either model.
- `agy models` listed `gemini-4-neon-high`, and agent-loop passes it to `agy --model`. This check did not confirm which model a real turn runs.
- `role dispatch` appends the events of a turn to the `--transcript` file. A dispatch that is refused before its first event appends nothing.
- `set-model` accepts `--transcript` and writes no line.
- A missing transcript directory logs a warning and does not change the dispatch outcome.
- `role dispatch` does not refuse a transcript path inside the work tree. An untracked file there that Git does not ignore makes the tree dirty.
- The `role` commands do not enforce the route order, the timeout count, the eight-step floor, or the single promotion. They cannot verify the approval behind `--user-approved`.
