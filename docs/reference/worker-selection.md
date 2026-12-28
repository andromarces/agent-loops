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

Approval
- This prompt approves only the worker changes that it names.
- It approves no merge, no force-push, no batch, and no other CLI, model, or effort.
- Decide each ambiguity yourself and record it with your reason. Do not wait for an answer.
- If a step needs any other approval, stop that loop and record why.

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
- Use `--reviewer codex --reviewer-model gpt-6.2-sol --reviewer-effort high`. Never change the reviewer.
- Pass `--cwd "<WORK_TREE>"` on every `role` command of that loop. The first dispatch also needs `--parent-session "<SESSION_ID>"`.
- Create the transcript directory before the first dispatch.
- Pass `--transcript "<TRANSCRIPT_DIR>/issue-<NUMBER>.jsonl"` on every `role dispatch` of that loop.
- Never read a transcript.

First worker
- Simple (Free): `--worker opencode --worker-model "opencode/deepseek-v4.1-flash-free#high"`
- Complex (Sonnet): `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`
- Pass no `--worker-effort` with OpenCode or Antigravity.

Precedence
- For worker retries and worker changes, these rules replace the abort, fallback, and budget-extension rules of the skill.
- An owner stop and every safety stop still come first, before a retry or a change. `mainWorkTreeChanged` is one safety stop.
- A stall action comes before the repeated-reject rule of the skill.

Step budget
- Steps left are `maxSteps` minus `stepsUsed` from the latest envelope.
- With no step left, make no change and no dispatch. Finish an accepted loop, or stop it.

Worker errors (`status: "error"`)
- Quota: `quotaExhausted: true`, or for Claude an explicit CLI usage-limit message in `error`. Act at once.
- Timeout: `error` reads `worker timed out after <seconds> seconds`. After the first, dispatch the same worker again. Act on the second in a row.
- Any other error, such as `no-route` or `refusedModel`: never change the worker. Retry only as the skill allows, then stop the loop.
- Never read quota or timeout from `report` or `raw`.

Action on quota or a second timeout
- Free: change to Go.
- Go, quota: stop the loop.
- Go, second timeout: confirm both timeouts. Then promote if eligible, else stop the loop.
- Sonnet as first worker: change to Antigravity.
- Antigravity, or Sonnet after promotion: stop the loop.

Stall, which you confirm
- Two successful worker turns in a row with no change, although edits were required.
- Or the same worker or reviewer blocker after one clear correction.
- An `ok` turn has no change when `workTree.head` is unchanged and `workTree.clean` is true.
- New findings, scope disputes, and external failures do not count.
- A failed test alone is no stall, but it can prove that the same blocker remains.
- Reject counts, context size, and cache expiry are no stall.

After an `ok` worker turn or a review, use the first line that fits
- External failure: do not change the worker. Retry only as the skill allows, then stop the loop.
- Stall on Free or Go: promote if eligible, else stop the loop.
- Stall on Sonnet or Antigravity: stop the loop.
- First turn with no change, although edits were required: dispatch the same worker again.
- Blocker: decide any scope dispute first. Then give one clear correction for a blocker that stands.

Eligible to promote: a simple loop with at least eight steps left and no earlier promotion.

Reviewer errors
- Retry the same turn only as the skill allows. Otherwise stop the loop.

Commands, run the way the skill runs `agent-loop`
- Change the worker, which only you do: `agent-loop role set-model --cwd "<WORK_TREE>" --parent-session "<SESSION_ID>" --user-approved <CHANGE_FLAGS>`
  - To Go: `--worker-model "opencode-go/deepseek-v4.1-flash#high"`
  - To Antigravity: `--worker agy --worker-model gemini-4-neon-high`
  - Promotion: `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`
- Stop a loop: `agent-loop role abort --cwd "<WORK_TREE>" --reason "<REASON>"`. A `halted` run takes no abort.
- Keep the work tree of a stopped loop. Continue the other loops.

After a worker change
- Keep the same run. Count timeouts and stalls anew, and never return to an earlier worker.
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
