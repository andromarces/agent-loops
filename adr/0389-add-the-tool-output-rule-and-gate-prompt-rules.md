# 0389. Add the tool-output rule and gate worker and reviewer prompt rules

## Status

partially-superseded

Partially superseded by [ADR 0402](0402-state-which-github-credential-a-child-can-use.md) in part: decision 4's keep clause for the GitHub credential rule. A `--worker-no-shell` worker prompt omits that rule. Every other decision stays in force.

## Supersedes

This ADR partially supersedes the ADRs below, each for the named part only.

- [ADR 0017](0017-run-a-test-command-before-each-reviewer-turn.md): decision 4's clause that the prompt states the timeout status is neither a pass nor a failure. A passing test run omits the failure and timeout guidance; every other run keeps it.
- [ADR 0019](0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md): decision 5 (guard 2)'s rule that the reviewer prompt carries the sandbox note. A full turn keeps the full note; a resumed turn carries one line that names the mode.
- [ADR 0037](0037-state-the-process-rule-in-child-prompts-and-add-no-dead-child-report.md): decision 1's rule that the first worker turn states the process rule. A `--worker-no-shell` first worker turn omits it.
- [ADR 0038](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md): decision 10's rule that the reviewer prompt carries a note for each of the three modes. A resumed turn carries one line that names the mode.
- [ADR 0040](0040-run-the-test-command-in-a-test-slot.md): decision 6's rule that every worker preamble states the test slot rule. A `--worker-no-shell` worker preamble omits it.
- [ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md): decision 4's rule that each worker turn states the test slot rule. A `--worker-no-shell` worker turn omits it.
- [ADR 0096](0096-wait-for-a-held-slot-in-a-bounded-red-run-and-report-a-miss.md): decision 5's rule that `redRunRule` renders in the first-turn worker preamble. A `--worker-no-shell` worker preamble omits it.
- [ADR 0099](0099-let-a-targeted-run-include-tests-that-read-a-changed-non-module-file-by-path.md): decision 3's rule that every worker and reviewer prompt carries the targeted-run bound. A `--worker-no-shell` worker prompt omits it.
- [ADR 0108](0108-report-a-literal-system-temporary-directory-entry-in-the-inherited-tmpdir-field.md): decision 4's rule that the literal-temporary-path prompt restriction stays. A `--worker-no-shell` worker prompt omits that restriction.
- [ADR 0138](0138-run-one-test-command-at-a-time-in-the-child-test-run-rule.md): decision 5's rule that both prompt paths render `testSlotRule`. A `--worker-no-shell` worker prompt omits it.
- [ADR 0166](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md): decision 1's rule that the first worker turn places the full-suite line before `Instructions:`. A `--worker-no-shell` worker turn omits it.
- [ADR 0173](0173-forbid-a-probe-copy-from-linking-a-work-tree-directory.md): decisions 1 to 6's worker probe-copy rules and acceptance checks 1 to 6. A `--worker-no-shell` worker prompt omits the probe-copy rule. Five probed CLIs passed the pnpm variable, so decision 6's pnpm clause is deleted too. Muse Code passed it on Windows (Probe results).
- [ADR 0174](0174-forbid-a-reviewer-probe-copy-from-linking-into-the-work-tree.md): decisions 5 and 6's worker probe-copy form and install ban. A `--worker-no-shell` worker prompt omits them.
- [ADR 0197](0197-gate-a-not-verified-live-check-on-the-task-tracking-issue.md): decision 1's rule that every reviewer turn carries the tracking gate, and alternative 4. The gate renders only when the init task names an issue.
- [ADR 0208](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md): decisions 1 and 7's rule that every batch loop takes the lock and that the prompts carry the lock steps. A no-shell worker takes no lock. The no-shell worker and its parent receive the short no-lock form. A shell worker whose command paths cannot render receives the read-write-read fallback.
- [ADR 0223](0223-restate-the-targeted-run-rule-beside-the-worker-task-text.md): decision 1's rule that the first worker turn places the targeted-run line beside the task text. A `--worker-no-shell` worker turn omits it.
- [ADR 0227](0227-skip-the-parent-dependency-install-for-an-out-of-tree-task.md): decision 4's rule that the `node_modules` link ban and the install ban stay in force. A `--worker-no-shell` worker prompt omits `ownNodeModulesRule`.
- [ADR 0238](0238-add-an-append-mode-to-body-lock.md): decision 7's worker-prompt and parent-prompt placement of the append form and body-edit rules. A no-shell worker prompt omits the append form, lock, read, write, edit, and diff rules. A no-shell parent prompt uses the short no-lock form.
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md): decision 2's statement that the denial never reaches the prompt. A `--worker-no-shell` worker prompt now omits every shell rule.
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decisions 2 and 3's delta content rules. A resumed delta carries the output rule and the gated fields that this ADR names.
- [ADR 0257](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md): decision 4's point to the worker prompt for body edits. The consequences that worker shell commands and the refspec push stay in the worker prompt alone also change. A no-shell parent prompt carries the short no-lock body form and the general no-shell rule. A no-shell parent prompt also omits the PR-branch clause. A no-shell worker prompt omits the push rule and the body-lock steps.
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md): decision 3 and the full placement clause of decision 4 for a no-shell worker. The hook-output text changes and closing issues is gated. A no-shell worker omits the lock, read, write, `gh issue edit`, and diff rules. It carries `BODY_DIFF_CHECK`, `NO_SHELL_BODY_EDIT_RULE`, and `taskIssueProtectionRule`.
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md): decision 2's carrying resumed delta and decision 6's no-other-prompt-byte rule. A shell carrying delta also carries the closing-issues rule. The output rule changes other prompt bytes. A no-shell carrying delta keeps `BODY_DIFF_CHECK`, `NO_SHELL_BODY_EDIT_RULE`, and `taskIssueProtectionRule`.
- [ADR 0275](0275-redact-download-token-urls-from-child-output.md): decision 3's rule that `privateRepoFileRule` renders in the full worker prompt. A `--worker-no-shell` worker prompt omits it because the rule directs `git` or `gh`.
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
The pnpm dependency-check text stays although the runtime sets that variable for every child process spawn.

## Decision

1. **One shared output rule.** `outputRule` in `src/prompts/rules.mjs` renders on full and resumed turns of both roles. The worker and reviewer form sends long command output to a temporary or scratch file. It prints only needed lines and reads line ranges.
2. **Read-only and no-shell forms.** A reviewer in the `read-only` sandbox gets a form with no file write. A `--worker-no-shell` worker gets the line-range sentence only. `auditReviewerPrompt` stays unchanged.
3. **Hook output to a file.** `hookOutputRule` writes the `git commit` or `git push` output into a file. It then prints the exit code and the failing and summary lines. It bars a pipe that hides the exit code and keeps the `Checks` report.
4. **No-shell prompt bound.** `runChild` passes `workerNoShell` to `workerPrompt` in both calls. A no-shell prompt omits rules whose action runs a command or process. A rule stays when a file tool or connector can break it and its text directs no command.
5. **No-shell omissions.** Omitted are the test slot, red run, hook slot, long suite, CI wait, and local browser rules. Other omitted rules are own `node_modules`, probe copy, PR-branch push, named push, hook output, commit message, and staging. The rest are `git status --porcelain`, closing issues, program target, process, temporary path and removal, private-repository read, targeted run, and full suite. Commit message, staging, and private-repository read stay omitted because each directs a `git` or `gh` command. `turnArtifactRule` stays on the full turn because a file tool can break it.
6. **No-shell body-edit rules.** The lock, read, write, `gh issue edit`, and diff rules are omitted. `BODY_DIFF_CHECK` and `taskIssueProtectionRule` stay when the body-edit gate is open. They render on full and carrying resumed turns, and a resumed no-shell turn also omits the `TMPDIR` rule. The new `NO_SHELL_BODY_EDIT_RULE` states the turn takes no body lock. It reads the shared body before and after the write. It restores only a line the first read held and a valid re-read lacks. On a failed re-read, it writes nothing more and reports it.
7. **No-shell role line.** The no-shell worker gets one role line: verify by reading and report each shell check as not run in `checks`.
8. **Parent text on a no-shell run.** `runLoop` passes `workerNoShell` to `initialPrompt`. `sharedBodyEditBlock` returns a short form in place of the locked block. It states no body lock, reads before and after the write, and notes a concurrent writer can still drop a line. A no-shell run omits the PR-branch clause and its named-refspec push sentence. Shared-tracking docs add the no-shell lock exception and the same limit. Shell text matches origin/main apart from the deleted push-default words, verified by a one-time render compare.
9. **Resumed hook-slot rule.** Only the full shell worker prompt renders `hookTestSlotRule`. ADR 0256 leaves test-slot rules out of the resumed delta. The issue's `Keep` instruction keeps the rule where it is and adds nothing to resumed turns.
10. **Delete the pnpm text.** `pnpmRunRule` and the two pnpm sentences of the worker probe-copy rule are deleted. The five probed CLIs passed the variable to their shell tool, so no agent-kind gate is needed. Muse Code passed it on Windows (Probe results) and was not probed on macOS. The `vp` store sentences, install bans, and reviewer text stay.
11. **Delete the push note.** `matchingPushNote` is deleted. The shell orchestrator prompt drops the matching push-default warning words and keeps the named-refspec rule.
12. **Gate closing issues.** `closingIssuesRule` renders only when the body-edit gate is open. A resumed shell worker delta that carries pending body-edit rules also carries it.
13. **Gate required-check exit-code lines.** The four exit-code lines render when the status is not `pass`, `failing`, or `pending`. A known status keeps the sentence `Report a failing required check as a blocker.`
14. **Gate the tracking rule.** `TRACKING_CHECK_RULE` renders only when the init task names an issue. `runChild` computes this from the init task and passes `taskNamesIssue` to each `reviewerPrompt` call. The test matches `#710`, `owner/repo#710`, `issue 710`, an issue URL, and the `Verification checklist` title in any letter case. Other free text does not match.
15. **Resumed sandbox line.** A resumed reviewer turn carries one line that names its sandbox mode. A full turn keeps the whole note, also when it resumes a stored session. A null mode adds no line. The mode is fixed at init and continuation, and `sandbox` is a constant of one `runChild` call.
16. **Omit passed-run guidance.** `testRunLines` omits the failure and timeout guidance when the status is `pass`. Every other status keeps it, and the work tree change lines stay.
17. **General parent rule for a no-shell worker.** One rule in `initialPrompt` states the worker has no shell and runs no command, commit, or push. It bars worker dispatch for an action that needs a shell. That action goes under `notDone` and `open`. The rule wins over each worker rule that needs a shell, such as a leftover commit. It appears before the worker rules it limits. It applies to worker modes and not review-only.

## Rule-placement search

Searched rule constants and the ADR decisions in force that place them in a worker prompt:

| Constant                                                                               | ADR decisions found                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `testSlotRule`                                                                         | 0040 decision 6, 0044 decision 4, 0099 decision 3, 0138 decision 5        |
| `redRunRule`                                                                           | 0096 decision 5                                                           |
| `hookTestSlotRule`                                                                     | None; resumed delta exclusion stays per ADR 0256                          |
| `longSuiteRule`                                                                        | None                                                                      |
| `ciWaitRule`                                                                           | None                                                                      |
| `localBrowserRule`                                                                     | None                                                                      |
| `ownNodeModulesRule`                                                                   | 0227 decision 4                                                           |
| `probeCopyRule`                                                                        | 0173 decisions 1 to 6, 0174 decisions 5 and 6                             |
| `namedPushRule`                                                                        | 0257 consequences                                                         |
| `hookOutputRule`, `commitMessageRule`, `stageOnlyNeededPathsRule`, `closingIssuesRule` | 0260 decision 4, 0270 decisions 2 and 6, 0284 decision 2                  |
| `programTargetRule`                                                                    | None                                                                      |
| `processRule`                                                                          | 0037 decision 1                                                           |
| `tempPathRule`                                                                         | 0108 decision 4                                                           |
| `tempRemovalRule`                                                                      | None                                                                      |
| `turnArtifactRule`                                                                     | None; kept                                                                |
| `privateRepoFileRule`                                                                  | 0275 decision 3                                                           |
| `targetedRunRule`                                                                      | 0223 decision 1                                                           |
| `fullSuiteRule`                                                                        | 0166 decision 1                                                           |
| `bodyLockRule`                                                                         | 0208 decision 7, 0238 decision 7, 0260 decision 4, 0270 decisions 2 and 6 |
| `bodyReadRule`, `bodyWriteRule`, `bodyEditRule`, `bodyDiffRule`                        | 0260 decision 3 and 4, 0270 decisions 2 and 6                             |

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
- Muse Code was not probed on macOS.

### Windows

The probes ran on 2026-12-31 (UTC) on Windows 11 build 10.0.26320.10270 with Node v27.0.0-alpha.0.6.0, at commit `e132ffa4f8de4073aecf33bea4f9c94f00564af7` ([issue #709](https://github.com/andromarces/agent-loops/issues/709)).
Each CLI ran in a disposable Git repository under the turn temporary directory.
Each CLI was started directly with the worker-turn arguments of its adapter, without the context-limit settings of a turn.
Antigravity ran with `--output-format stream-json` in place of the `json` of its adapter, so that the tool output could be read.
Each CLI had two turns: `pnpm_config_verify_deps_before_run=probe-709`, and a control with the variable removed.
Each prompt asked for a command that prints only that variable, and the proof came from the tool-call output.
Each CLI reported one version directly before and directly after each turn.

| CLI             | Version                | Model                               | Set                                         | Control |
| --------------- | ---------------------- | ----------------------------------- | ------------------------------------------- | ------- |
| Claude Code     | 2.1.358                | `claude-haiku-5-5`                  | Pass; Bash tool returned `probe-709`        | Unset   |
| Codex CLI       | 0.181.0-alpha.34       | `gpt-6-luna`, low effort            | Pass; command output `probe-709`, exit 0    | Unset   |
| OpenCode        | v0.0.0-dev-1642        | `opencode/deepseek-v4.1-flash-free` | Pass; shell tool returned `probe-709`       | Unset   |
| Copilot CLI     | 1.0.130-19             | `auto` (`mai-code-2-flash`)         | Pass; powershell tool returned `probe-709`  | Unset   |
| Antigravity CLI | 1.6.7                  | `gemini-4-neon-low`                 | Pass; `stream-json` run_command `probe-709` | Unset   |
| Muse Code       | 1.5.7 (1.5.7-R11883.1) | `muse-ember-1.1`                    | Pass; powershell tool returned `probe-709`  | Unset   |

- The table rests on 12 model turns, 6 set and 6 control, with 0 invalid.
- A first run of 12 model turns is not the basis of the table. Its Copilot pair ran on two versions, 1.0.130-19 set and 1.0.130-20 unset, so that control is invalid.
- The reviewer-turn arguments were not run.
- The Copilot processes had no `GH_TOKEN` or `GITHUB_TOKEN`, and had `COPILOT_AUTO_UPDATE` set to stop a CLI update.

## Consequences

- Every full and resumed worker and reviewer prompt carries one short output rule.
- A `--worker-no-shell` worker gets no rule that needs a shell, and its prompt is much smaller.
- The worker prompt loses 393 bytes of pnpm text and 142 bytes of rationale.
- Gated prompt text reaches only the turns whose condition holds.
- The worker and reviewer prompts save bytes on known check status and no-issue tasks.
- The mode cannot change inside one session. Interactive init refuses another mode; `--continue-from` refuses another mode.

## Alternatives

1. **Keep the pnpm text gated by agent kind.** Not taken. The five probed CLIs passed the variable to their shell tool on macOS. All six CLIs passed it on Windows (Probe results).
2. **Add the output rule only to the full turn.** Not taken. A resumed turn reads and runs commands too.
3. **Give a read-only reviewer the file-write form.** Not taken. The read-only sandbox cannot write a file.
4. **Keep the full tracking gate on every reviewer turn.** Not taken. The init task decides whether a tracking issue exists.

## Authors

Andro Marces

## Links

- [Issue #2721: Add a tool-output rule and gate prompt text that cannot apply](https://github.com/andromarces/agent-loops/issues/2721)
- [PR #2734: Add a tool-output rule and gate prompt rules that cannot apply](https://github.com/andromarces/agent-loops/pull/2734)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- Code: `outputRule` and `probeCopyRule` in `src/prompts/rules.mjs`, `workerPrompt` in `src/prompts/worker.mjs`, `reviewerPrompt` in `src/prompts/reviewer.mjs`, and `runChild` in `src/child-turn.mjs`
- Tests: `tests/prompts/rules.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/child-turn.worker-no-shell-prompt.test.mjs`, and `tests/child-turn.reviewer-tracking-gate.test.mjs`
- [ADR Index](README.md)
