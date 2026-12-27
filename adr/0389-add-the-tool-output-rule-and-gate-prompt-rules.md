# 0389. Add the tool-output rule and gate worker and reviewer prompt rules

## Status

accepted

## Supersedes

This ADR partially supersedes the ADRs below, each for the named part only.

- [ADR 0017](0017-run-a-test-command-before-each-reviewer-turn.md): decision 4's clause that the prompt states the timeout status is neither a pass nor a failure. A passing test run omits the failure and timeout guidance; every other run keeps it.
- [ADR 0019](0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md): decision 5 (guard 2)'s rule that the reviewer prompt carries the sandbox note. A full turn keeps the full note; a resumed turn carries one line that names the mode.
- [ADR 0037](0037-state-the-process-rule-in-child-prompts-and-add-no-dead-child-report.md): decision 1's rule that the first worker turn states the process rule. A `--worker-no-shell` first worker turn omits it.
- [ADR 0038](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md): decision 10's rule that the reviewer prompt carries a note for each of the three modes. A resumed turn carries one line that names the mode.
- [ADR 0040](0040-run-the-test-command-in-a-test-slot.md): decision 6's rule that every worker preamble states the test slot rule. A `--worker-no-shell` worker preamble omits it.
- [ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md): decision 4's rule that each worker turn states the test slot rule. A `--worker-no-shell` worker turn omits it.
- [ADR 0096](0096-wait-for-a-held-slot-in-a-bounded-red-run-and-report-a-miss.md): decision 5's rule that `redRunRule` renders in the first-turn worker preamble. A `--worker-no-shell` worker preamble omits it.
- [ADR 0166](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md): decision 1's rule that the first worker turn places the full-suite line before `Instructions:`. A `--worker-no-shell` worker turn omits it.
- [ADR 0173](0173-forbid-a-probe-copy-from-linking-a-work-tree-directory.md): decision 6's pnpm dependency-check clause and acceptance check 6. All five CLIs passed the variable to their shell tool, so the clause is deleted.
- [ADR 0197](0197-gate-a-not-verified-live-check-on-the-task-tracking-issue.md): decision 1's rule that every reviewer turn carries the tracking gate, and alternative 4. The gate renders only when the init task names an issue.
- [ADR 0223](0223-restate-the-targeted-run-rule-beside-the-worker-task-text.md): decision 1's rule that the first worker turn places the targeted-run line beside the task text. A `--worker-no-shell` worker turn omits it.
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md): decision 2's statement that the denial never reaches the prompt. A `--worker-no-shell` worker prompt now omits every shell rule.
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decisions 2 and 3's delta content rules. A resumed delta carries the output rule and the gated fields that this ADR names.
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md): decision 4's last sentence that the named rules render as before. The hook-output text changes and the closing-issues rule is gated.
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md): decision 2's carrying resumed delta and decision 6's no-other-prompt-byte rule. The carrying delta also carries the closing-issues rule, and the output rule changes other prompt bytes.
- [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md): decision 2's rule that a resumed delta with the gate closed is byte-identical to the earlier delta. The shared output rule renders on every resumed worker turn.
- [ADR 0307](0307-state-the-worker-turn-time-limit.md): decision 3's description of the resumed delta content. The delta also carries the shared output rule and the other gated rules.

## Date

2026-12-28

## Context

Issue #2721 reports three problems in the worker and reviewer prompts.
Shell file reads and `git diff` were about 79% of tool output in saved Claude worker sessions.
Of the worker output that named a repository file, 83% came from an already-read file.
`hookOutputRule` forbids `tail` and `head` on a commit or a push, so the full output stays in context.

Both prompts also carry text that cannot apply to the turn.
A `--worker-no-shell` worker still receives shell rules.
A reviewer turn receives rules that depend on a known required-check status or an init task.
The pnpm dependency-check text stays although the runtime sets that variable for every child spawn.

## Decision

1. **One shared output rule.** `outputRule` in `src/prompts/rules.mjs` renders on full and resumed turns of both roles. The worker and reviewer form sends long command output to a temporary or scratch file. It prints only needed lines and reads line ranges.
2. **Read-only and no-shell forms.** A reviewer in the `read-only` sandbox gets a form with no file write. A `--worker-no-shell` worker gets the line-range sentence only. `auditReviewerPrompt` stays unchanged.
3. **Hook output to a file.** `hookOutputRule` writes the `git commit` or `git push` output into a file. It then prints the exit code and the failing and summary lines. It bars a pipe that hides the exit code and keeps the `Checks` report.
4. **No-shell prompt bound.** `runChild` passes `workerNoShell` to `workerPrompt` in both calls. A no-shell prompt omits rules whose action runs a command or process or reads an environment variable. The prompt keeps rules that limit edits, content, and the report.
5. **No-shell omissions.** Omitted are the test slot, red run, hook slot, long suite, CI wait, and local browser rules. Other omitted rules are own `node_modules`, probe copy, PR-branch push, named push, hook output, commit message, and staging. The rest of the omitted rules are `git status --porcelain`, closing issues, program target, and process. They also include temporary path and removal, turn artifact, private-repository read, targeted run, and full suite.
6. **No-shell body-edit rules.** The lock, read, write, `gh issue edit`, and diff rules are omitted. `taskIssueProtectionRule` stays when the body-edit gate is open. A resumed no-shell turn also omits the `TMPDIR` rule.
7. **No-shell role line.** The no-shell worker gets one role line: verify by reading and report each shell check as not run in `checks`.
8. **Delete the pnpm text.** `pnpmRunRule` and the two pnpm sentences of the worker probe-copy rule are deleted. All five CLIs passed the variable to their shell tool, so no agent-kind gate is needed. The `vp` store sentences, install bans, and reviewer text stay.
9. **Delete the push note.** `matchingPushNote` is deleted. The orchestrator prompt drops the matching push-default warning words and keeps the named-refspec rule.
10. **Gate closing issues.** `closingIssuesRule` renders only when the body-edit gate is open. A resumed turn that carries pending body-edit rules also carries it.
11. **Gate required-check exit-code lines.** The four exit-code lines render when the status is not `pass`, `failing`, or `pending`. A known status keeps the sentence `Report a failing required check as a blocker.`
12. **Gate the tracking rule.** `TRACKING_CHECK_RULE` renders only when the init task names an issue. `runChild` computes this from the init task and passes `taskNamesIssue` to each `reviewerPrompt` call. The test matches `#710`, `owner/repo#710`, `issue 710`, and an issue URL.
13. **Resumed sandbox line.** A resumed reviewer turn carries one line that names its sandbox mode. A full turn keeps the whole note, also when it resumes a stored session. A null mode adds no line. The mode is fixed at init and continuation, and `sandbox` is a constant of one `runChild` call.
14. **Omit passed-run guidance.** `testRunLines` omits the failure and timeout guidance when the status is `pass`. Every other status keeps it, and the work tree change lines stay.

## Probe results

Each probe ran on macOS on 2026-12-28 in a disposable directory under the turn temporary directory.
Each CLI ran with the shell-permission arguments of its adapter and `pnpm_config_verify_deps_before_run=probe-2721`.
Each prompt asked the CLI to print only that variable with its shell tool.
The proof came from the tool-call output.

| CLI             | Version          | Date       | Result                                                          |
| --------------- | ---------------- | ---------- | --------------------------------------------------------------- |
| Claude Code     | 2.1.358          | 2026-12-28 | Pass; Bash tool returned `probe-2721`                           |
| Codex CLI       | 0.181.0-alpha.22 | 2026-12-28 | Pass; command output `probe-2721\n`, exit 0                     |
| OpenCode        | v0.0.0-dev-1614  | 2026-12-28 | Pass; shell tool output `probe-2721\n`, exit 0                  |
| Copilot CLI     | 1.0.130-12       | 2026-12-28 | Pass; shell output `probe-2721\n`, exit 0                       |
| Antigravity CLI | 1.6.4            | 2026-12-28 | Pass; `stream-json` run_command output `probe-2721\r\n`, exit 0 |

- The probe runs used model `haiku`, `gpt-6-luna` at low effort, `opencode-go/deepseek-v4.1-flash`, `auto`, and `Gemini Neon (Low)`.
- Antigravity's adapter format, `json`, prints no tool-call output. Its probe used `stream-json` to read the `run_command` output.
- Windows is not verified. Issue #709 holds the Windows checklist item for every CLI.

## Consequences

- Every full and resumed worker and reviewer prompt carries one short output rule.
- A `--worker-no-shell` worker gets no rule that needs a shell, and its prompt is much smaller.
- The worker prompt loses 393 bytes of pnpm text and 142 bytes of rationale.
- Gated prompt text reaches only the turns whose condition holds.
- The worker and reviewer prompts save bytes on known check status and no-issue tasks.
- The mode cannot change inside one session. Interactive init refuses another mode; `--continue-from` refuses another mode.

## Alternatives

1. **Keep the pnpm text gated by agent kind.** Not taken. All five installed CLIs passed the variable to their shell tool on macOS.
2. **Add the output rule only to the full turn.** Not taken. A resumed turn reads and runs commands too.
3. **Give a read-only reviewer the file-write form.** Not taken. The read-only sandbox cannot write a file.
4. **Keep the full tracking gate on every reviewer turn.** Not taken. The init task decides whether a tracking issue exists.

## Authors

Andro Marces

## Links

- [Issue #2721: Add a tool-output rule and gate prompt text that cannot apply](https://github.com/andromarces/agent-loops/issues/2721)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- Code: `outputRule` and `probeCopyRule` in `src/prompts/rules.mjs`, `workerPrompt` in `src/prompts/worker.mjs`, `reviewerPrompt` in `src/prompts/reviewer.mjs`, and `runChild` in `src/child-turn.mjs`
- Tests: `tests/prompts/rules.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/child-turn.worker-no-shell-prompt.test.mjs`, and `tests/child-turn.reviewer-tracking-gate.test.mjs`
- [ADR Index](README.md)
