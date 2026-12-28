# Choose a worker by issue complexity

This optional example resolves up to five issues and chooses each first worker by complexity. It needs an [installed](install.md#install) `/agent-loop` skill for Claude Code, signed-in worker and reviewer CLIs, and `gh`.

Replace `<REPOSITORY_PATH>` and `<TRANSCRIPT_DIR>`. Then paste the whole block into an interactive Claude Code session that runs Opus.

## Prompt

```text
/agent-loop
Resolve up to five issues of one repository with interactive `role` runs. Do not start a batch.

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
- Create the transcript directory before the first dispatch.
- Pass `--transcript <TRANSCRIPT_DIR>/issue-<number>.jsonl` on every `role dispatch` of that loop.
- Never read a transcript.

First worker
- Simple (Free): `--worker opencode --worker-model "opencode/deepseek-v4.1-flash-free#high"`
- Complex (Sonnet): `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`
- Pass no `--worker-effort` with OpenCode or Antigravity.

Signals from a worker envelope
- Quota: `quotaExhausted: true`. For Claude, also an explicit Claude CLI usage-limit message in `error`.
- Timeout: `error` reads `worker timed out after <seconds> seconds`.
- No change: `status: "ok"`, the same `workTree.head` as before, and `workTree.clean: true`, although the turn required edits.
- Steps left: `maxSteps` minus `stepsUsed`.
- Never read quota or timeout from `report` or `raw`. No other failure permits a worker change.

Availability: quota, or two consecutive worker timeouts
- Free: change to Go with `--worker-model "opencode-go/deepseek-v4.1-flash#high"`.
- Go: quota stops the loop. Two more consecutive timeouts permit a promotion.
- Complex on Sonnet: change to `--worker agy --worker-model gemini-4-neon-high`.
- Complex on Antigravity, or a promoted loop: stop the loop.
- Each worker change resets the timeout count. Never return to an earlier worker.

Promotion: simple loops only, once per loop
- Promote to `--worker claude --worker-model claude-sonnet-5-6 --worker-effort high`.
- Require at least eight steps left, and confirm one of these reasons yourself:
  - two consecutive timeouts on Go
  - two consecutive no-change turns
  - the same blocker again after one clear correction
- Resolve a scope dispute first.
- These never count: new findings, scope disputes, external failures, test failures, reject counts, context size, and cache expiry.
- A complex or promoted loop stops after two consecutive no-change turns or a repeated blocker.

Worker change
- Only you run `agent-loop role set-model --user-approved`, with the flags above. Keep the same run.
- Then give the worker a focused handoff: the goal, the open findings, and the current state.
- Tell the worker to read `git status` and `git diff` first. It keeps good work and may selectively revert broken worker edits.

Stop and report
- An owner stop comes before every rule here.
- To stop a loop, run `role abort` with the reason. Keep its work tree. Continue the other loops.
- Keep one record per loop, apart from the transcript.
- Each record holds complexity, rationale, worker routes, switch reasons, reviewer turn and reject counts, outcome, and ambiguity decisions.
- At the end, give every record, pull request, and transcript path.
```

## CLI limitations

Checked on 2026-12-28 with help text, source code, and fake CLIs. The versions were agent-loop 0.10.0, Claude Code 2.1.358, codex-cli 0.181.0-alpha.33, OpenCode v0.0.0-dev-1625, and Antigravity CLI 1.6.4. No model turn ran.

- A role envelope has no timeout field and no no-change field. A timeout shows only as the `error` text.
- `quotaExhausted` comes from OpenCode and Antigravity. Claude Code and Codex set no quota field. This check did not observe the wording of a real Claude usage-limit error.
- agent-loop passes the OpenCode `#high` suffix to `--model` unchanged. It refuses the suffix together with `--worker-effort`. This check did not confirm that OpenCode applies `high` to either model.
- `agy models` listed `gemini-4-neon-high`, and agent-loop passes it to `agy --model`. This check did not confirm which model a real turn runs.
- `--transcript` appends on each `role dispatch`. `set-model` accepts the flag and writes no line.
- A missing transcript directory logs a warning, and the dispatch still succeeds.
- A transcript path inside the work tree is not refused, and it makes the work tree dirty.
- The runtime does not enforce the route order, the timeout count, the eight-step floor, or the single promotion. `set-model --user-approved` trusts the parent.
