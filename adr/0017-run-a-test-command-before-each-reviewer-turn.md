# 0017. Run an operator test command before each reviewer turn

## Status

partially-superseded

Partially superseded by [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md). ADR 0040 replaces the unconditional run of decision 2 with a run inside a machine-wide test slot, replaces the decision 11 statement that the reviewer cannot run a targeted test, and extends decisions 3, 4, 7, and 9 for the slot.

Partially superseded by [ADR 0263: Omit the tail of a passing test run from model payloads](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md). ADR 0263 replaces the passing-run part of decision 5, the passing-run tail presentation of decision 6, and the passing-run `testRun` reporting shape of decision 10.

Partially superseded by [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md). ADR 0275 replaces the decision 6 sentence that states the runtime detects no other secret: a shape-based rule also redacts a `token` query parameter value in a `raw.githubusercontent.com` URL at the output boundaries that ADR 0275 names.

Partially superseded by [ADR 0327: Redact values of variables named by a secret segment](0327-redact-values-of-variables-named-by-a-secret-segment.md). ADR 0327 replaces the decision 6 list of the variable names that count as secret.

Partially superseded by [ADR 0361: Mask a secret value without its final line break](0361-mask-a-secret-value-without-its-final-line-break.md). ADR 0361 replaces the decision 6 rule that redaction matches the exact value only.

Partially superseded by [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md). ADR 0367 replaces the Windows part of the approved limit of decision 4, for an orphan that its step reaches.

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 4's clause that the prompt states the timeout status is neither a pass nor a failure. A passing test run omits the failure and timeout guidance; every other run keeps it. Every other part stays in force.

Parts in force. Each decision that the table does not name is in force in full.

| Decision | Replaced part                                                                                                                                                                                                                          | Replaced by                                                                                                                                                | In force                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 2        | The run before each reviewer turn with no condition. The read-only invocation of a Codex reviewer.                                                                                                                                     | ADR 0040 (run in a test slot), ADR 0019 (`workspace-write` opt-in), ADR 0038 (no sandbox by default)                                                       | Every other part.                                                              |
| 3        | None. Extended: the command environment also carries the test-slot marker.                                                                                                                                                             | ADR 0040                                                                                                                                                   | All of the decision.                                                           |
| 4        | The approved Windows limit, for an orphan that the turn end step reaches. Extended: the slot wait has its own bound, the command bound starts once the slot is held, and a cancel during the wait gives a `canceled` result.           | ADR 0367 (limit), ADR 0040 (extension)                                                                                                                     | Every other part.                                                              |
| 5        | For a passing run: the reviewer sees the tail, and the prompt names the cut.                                                                                                                                                           | ADR 0263                                                                                                                                                   | Every other part, with the reviewer tail and the named cut of every other run. |
| 6        | For a passing run: the tail goes to the model, the result, the state file, and the transcript. The sentence that the runtime detects no other secret. The list of the variable names that count as secret. The exact-value-only match. | ADR 0263 (tail), ADR 0275 (sentence), ADR 0327 (list), ADR 0361 (match)                                                                                    | Every other part.                                                              |
| 7        | None. Extended: a command that did not run for lack of a slot reports `workTreeChanged: false`.                                                                                                                                        | ADR 0040                                                                                                                                                   | All of the decision.                                                           |
| 9        | None. Extended: a `slot-timeout` and a slot that cannot be acquired are also results.                                                                                                                                                  | ADR 0040                                                                                                                                                   | All of the decision.                                                           |
| 10       | The `testRun` shape of a passing run: it holds the tail.                                                                                                                                                                               | ADR 0263                                                                                                                                                   | Every other part.                                                              |
| 11       | The statement that the reviewer cannot run a targeted test or an ad-hoc probe.                                                                                                                                                         | ADR 0040 (targeted test), ADR 0044 (`--if-held` routing), ADR 0019 (`workspace-write` opt-in for local tests and probes), ADR 0038 (no sandbox by default) | The `--test-cmd` result shows only the result of the whole command.            |

## Date

2026-10-04

## Context

A reviewer turn runs read-only: `readOnly = !isWorker` in `runChild`, which for a Codex reviewer is `-c sandbox_mode="read-only"`. Direct probes on 2026-10-04 (macOS, codex-cli 0.162.0-alpha.9) showed that the suite cannot start there. `pnpm exec vitest` exits 1 with `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`, and `./node_modules/.bin/vitest` exits 1 with `EPERM` on `node_modules/.vite-temp`. An unsandboxed run passed. The reviewer `Checks` line then excludes the tests.

ADR 0011 already supplies the required-check status to the reviewer prompt from the runtime. A run with no PR, or with unpushed local state, has no CI result to read, so that status does not cover it.

Issue #420 asks for an optional `--test-cmd` that the runtime runs before each reviewer turn and supplies as advisory evidence, with the same mechanism as ADR 0011.

## Decision

1. `--test-cmd <command>` is an optional run input on both paths: a headless option, and an init flag of `agent-loop role`. A run without it changes nothing: the reviewer prompt, the result, the envelope, and the state file keep their earlier shape. `--test-cmd-timeout <seconds>` is the bound (item 4) and needs `--test-cmd`. A blank command is refused at parse time.
2. The runtime runs the command in the run's `--cwd` before each reviewer turn, in the runtime process, so no CLI sandbox applies to it. It never runs before a worker turn. The orchestrator keeps `readOnly: true` and the `withMutationCheck` wrapper, the reviewer keeps its read-only invocation and its mutation check, and no adapter option changes. Partially superseded by [ADR 0040](0040-run-the-test-command-in-a-test-slot.md): the command runs only inside a machine-wide test slot. The read-only invocation of a Codex reviewer no longer holds: [ADR 0019](0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md) adds a `workspace-write` opt-in, and [ADR 0038](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md) runs that reviewer with no sandbox by default.
3. **Arbitrary command.** The runtime runs a command that the operator wrote, with its own privileges and environment, outside every sandbox.
   - The flag is the only source. The command is read from `--test-cmd` at init (interactive) or from the command line (headless) and from nowhere else. A worker report, a reviewer report, an orchestrator action, a task text, and a prompt never set or change it. The flag is the source on every dispatch, a resume included: the state file never holds the command, so nothing read from it runs. Init stores a SHA-256 digest of the command. A later call that passes a different `--test-cmd` is refused, and a reviewer dispatch of a run that set one must pass it again, or it is refused before it charges a step. The digest only detects a changed flag, and the refusal never prints a stored value. The headless `--continue-from` transcript records the command and never reads it back.
   - A child process with write access to the runs root could rewrite the digest or the bound, as it could rewrite `cwd` and `pr`. That can refuse a dispatch or change the bound, and it can never make the runtime run a command, because the command is never read from the state file. The bound is read from the state file and is the one stored value that a rewrite changes.
   - The command goes to the platform shell as one string: `/bin/sh -c` on POSIX and `cmd.exe` on Windows (Node `shell: true`). The runtime adds no quoting and no escaping. The operator writes the command in the syntax of the shell that runs it, so a command that quotes one way on POSIX needs its own form on Windows.
   - The environment is the environment of the runtime. The operator passes secrets by environment and never in the command text. Item 6 states what the runtime does with the command text when a secret reaches it anyway.
4. **Time bound.** The default is 600 seconds, because a suite outruns the 60 second `gh` read bound (`DEFAULT_READ_TIMEOUT_MS`). `--test-cmd-timeout` sets it. A command that reaches the bound is killed together with the descendants that the kill below reaches, and is reported as `timed-out`, with `exitCode: null` always: the code that the killed command exits with, or that `taskkill` reports, is never reported. That status is neither a failure nor a pass, and the prompt says so. The runtime owns the timer and kills only what it owns. On POSIX execa starts the command as the leader of a process group that the runtime creates, and the runtime sends SIGKILL to that group, which reaches the command, its descendants, and an orphan that stayed in the group. On Windows execa runs `taskkill /T /F`, which walks the parent links of the command. The runtime never signals a process by name, by environment, or by a host-wide scan. **Approved limit.** The repository owner approved this limit on 2026-10-04: an orphan that left the runtime's process group, for example through `setsid` or a detached spawn, can survive a timeout or a cancel on POSIX, and an orphan whose parent exited before the kill can survive on Windows. The Windows evidence: execa 10.0.1 `lib/terminate/kill-descendants.js` uses `taskkill` only, and Node `child_process` exposes no job object, so no mechanism in the installed tooling reaches a Windows orphan. A runtime that exits while the command runs is covered by ADR 0028. The POSIX alternative, a host-wide scan that selects processes by an environment tag, was built and removed: the review found that it selected unrelated processes and that its scan time had no bound, and a runtime must never kill a process it does not own. The Acceptance line "no child process stays running" therefore holds for the command and every process that stays in its group on POSIX, and for every process that keeps its parent link on Windows. The bound is separate from the turn `--timeout` and does not count against it. A cancel kills the tree the same way, takes the after snapshot, and ends the turn as any cancel does, with the result (`status: "canceled"`, `exitCode: null`) carried on the cancel error, so a write that the command made before the cancel is reported.
5. **Output size.** The runtime streams the output and keeps a rolling window of 16 KiB, so memory stays bounded however noisy the command is. The reviewer sees the last 8 KiB of text. The result carries `outputBytes` and `truncated`, and the prompt names the cut. Partially superseded by [ADR 0263](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md): a passing run sends no tail to the reviewer and names no cut.
6. **Output as prompt content.** The tail goes to a model, the result, the state file, and the transcript. Partially superseded by [ADR 0263](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md): the tail of a passing run is omitted from them.
   - The tail is untrusted data. It can hold text that reads as an instruction, so the prompt says so before the tail and puts the tail in a fence that is longer than any backtick run in it. Control characters other than newline and tab are removed.
   - **Exact value.** The runtime redacts by exact value. The rule covers each environment variable whose name contains `token`, `secret`, `passw`, `key`, `credential`, or `auth`. Its value must be at least 8 characters long. The value becomes `[redacted:NAME]` in the tail and in the reported command. The list of names in this item is superseded by [ADR 0327](0327-redact-values-of-variables-named-by-a-secret-segment.md). The exact-value match in this item is superseded by [ADR 0361](0361-mask-a-secret-value-without-its-final-line-break.md) for a value that ends in a line break.
   - **Other secrets.** The runtime does not detect other secrets. A secret that the command derives, encodes, or reads from a file reaches the reviewer. So does a secret in a variable with another name. The prompt tells the reviewer not to repeat one. This is a mitigation, not a guarantee. Partially superseded by [ADR 0275](0275-redact-download-token-urls-from-child-output.md): a `token` query parameter value in a `raw.githubusercontent.com` URL is also redacted at the output boundaries that ADR 0275 names.
   - **Command text rule (issue #431).** The runtime redacts the command text with the same exact-value rule, and never refuses a command. It shows the command only through `redactAndClean`, in every output: the `testRun.command` field of the reviewer prompt, the interactive envelope, `lastResult` in the state file, the headless result prompt, the transcript event, and the fatal error report on stderr, plus the `testCmd` option that the headless transcript records. The runtime runs the original text. The runtime also redacts the same values from every error text and log line that it prints or records: the parser refusals and usage errors of both CLI entry points (an unknown argument, a bad `--mode` or agent value, a stray argument that an unquoted command leaves behind), the refusal of a changed or missing `--test-cmd`, the error envelope, the `error` of `lastResult`, the transcript `error`, the stderr report, and the log lines. A non-string message or a thrown non-Error is serialized first and then redacted, and a value that cannot be read or serialized prints a fixed placeholder. The transcript write warning and the stdout failure warning go through the same redaction. A refusal for a changed or missing `--test-cmd` prints no command and no stored value.
   - **JSON-escaped form.** The redaction also matches the JSON-escaped form of each value, so a value with a quote or a backslash does not survive in a serialized error.
   - **Overlapping values (issue #521).** Each round finds every occurrence of every value, raw and escaped, on the current text, merges the overlapping ones, and replaces each merged run in one pass. A round is a linear scan for each value. The first two rounds use `[redacted:NAME]`, one marker for each distinct marker text of the variables in the run, with the name as the environment reports it. A variable whose marker would hold a value gets `[*]`. The second round exists because a marker next to text can form a value, and it names the variable as the earlier per-value replacement did. Later rounds use `[*]`, which is shorter than the match. After at most 5 rounds, text that still holds a value becomes `[*]`, so the cost is bound for any input at the price of the text in an adversarial case. An escaped form that holds the raw form, as for a value that starts with a quote or a backslash or ends with a backslash, adds no match, and the raw match leaves the escape backslash, as the earlier replacement did. Guarantees: the result holds no complete value, raw or escaped, and a second redaction of the result returns it unchanged. Two variables with one value share one match, named for the first variable in the environment, as before. Guarantee: no complete value survives in the result, raw or escaped. Every occurrence of a value that the input holds, and every occurrence that a round forms from a marker and the text next to it, is replaced in full, so no part of an occurrence stays. Two exceptions: the escape backslash that the raw match leaves for an escaped form that holds the raw form, and text that holds only a piece of a value, which stays as it is. Parity with the earlier per-value replacement, tested for one secret-named variable: the result is byte-identical when the occurrences of its value, raw and escaped, do not overlap, and the earlier result holds no complete value, in a marker or across a marker and the text next to it. With several values, a value that occurs in marker text, or an occurrence that overlaps another, the result can differ from the earlier result. The differences are not a closed list, and the tests pin examples: a merged run gives one marker where the earlier result gave one for each match, and a value in the marker of another variable gives `[*]` where the earlier result nested a marker in the marker. A marker holds the variable name, which can hold control or non-ASCII characters, so the control-character cleanup of the command text and of the tail can change a marker, and both paths redact again after that cleanup. The cut of a log line to 300 characters is also followed by a redaction in which every marker is `[*]`, so the line never exceeds 303 characters. Limits: the guarantee covers the text that the redaction returns and the paths above. A later serialization of the result, for example into JSON, is not covered.
   - **No execa command line in a message.** An execa `message`, `shortMessage`, `command`, and `escapedCommand` hold the arguments in the quoting of the platform shell, for example `'\''` on POSIX, which no fixed list of escaped forms covers. A runtime-authored message never embeds them. The Copilot launcher failure report is built from the exit code, the signal, and the error code, plus a fixed description, and then goes through the same redaction. The fallback detail of a failed `git` call in `src/lib/local-files.mjs` is the stderr of git or the error code. The other execa callers build their messages from their own fields.
   - **Inherited stdio (approved limit: child-authored output).** The only child that the runtime spawns with inherited stdio is `copilot`, started by the Copilot launcher (`stdio: "inherit"`). Every other child, the agent CLIs and the test command, writes to a pipe that the runtime reads, so its text reaches an output only through the paths above. The runtime writes nothing of its own to the inherited streams: it passes the task as arguments and the child writes the output. The runtime cannot redact text that another process writes straight to the terminal without a filter on that stream, and a stream filter is out of scope: it would own a terminal that `copilot` drives interactively. A secret that `copilot` prints is therefore outside this rule.
   - **Over-redaction trade-off.** The match is on the value, so a secret-named variable with a common value of 8 or more characters, for example `APP_AUTH_MODE=production`, also masks that word where it appears in an error. The marker `[redacted:APP_AUTH_MODE]` names the variable, so the reader sees what was masked and can read the value from the environment. The runtime keeps the redaction: a narrower rule, such as one that skips words or lowercase values, would also skip a real passphrase or hex secret of that shape, and the runtime cannot tell the two apart. The name test is case-insensitive, so `Github_Token` matches like `GITHUB_TOKEN`, and the marker shows the name that the operating system reports. Windows probe (issue #497, 2026-10-10, Windows 11, Node 26.8.1, synthetic values): `process.env` holds one slot for all casings of a name. The slot keeps the first casing that created it, and a later write under another casing changes the value and not the name. `Object.entries(process.env)` therefore lists one name, and the marker shows it, for example `[redacted:Probe497_Token]` for a slot created as `Probe497_Token` and then written as `probe497_token`. The value of that slot is redacted in the command text, in an error text, and in a log line, and no second casing holds an unredacted value. A child `env` object with two casings of one name reaches the child with one casing. That casing sorts first by code unit order, and the child gets its own value. Insertion order does not decide it. The Windows probe of issue #601 (2026-10-10, Windows 11, Node 26.8.1) passed a plain `env` object to `spawnSync`. The next bullet holds the script and its output. A plain `env` object, which the tests pass to `redactEnvSecrets`, is case-sensitive: two casings are two variables, and both values are redacted, as on POSIX. The behavior differs from POSIX only in the single slot, so one Windows-only test pins it in `tests/lib/test-cmd.test.mjs`. No defect was found. POSIX `process.env` is case-sensitive, so two casings are two variables, the case that the plain-object tests cover. The live POSIX run of issue #601 (2026-10-10, macOS, Darwin 27.2.0 arm64, Node 26.11.1, synthetic values) confirms it: a child that gets `Probe601_Token` and `probe601_token` holds both, and the real redaction paths replace both values, each under its own marker. The last bullet holds the script and its output. Linux is not verified: this host is macOS. A literal secret that matches no environment value, for example a token typed as an argument, is not detected and reaches those outputs unchanged. The operator keeps such a value out of the command and passes it by environment, where the value is redacted. The same limit applies to the SHA-256 digest in the state file: it is not a redaction of a low-entropy secret, so the digest holds no secret only for a command that carries none.
   - **Casing probe script (issue #601).** Save the script as `probe.mjs` and run `node probe.mjs` on Windows. Each line shows the insertion order of the keys, then the variable that the child holds.

     ```js
     import { spawnSync } from "node:child_process";
     const child = `console.log(Object.entries(process.env).filter(([k]) => /^probe601_/i.test(k)).map(([k, v]) => k + "=" + v).join())`;
     const base = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH };
     const cases = [
       { Probe601_Name: "A", probe601_name: "B" },
       { probe601_name: "B", Probe601_Name: "A" },
       { Probe601_aB: "A", Probe601_Ab: "B" },
       { Probe601_Ab: "B", Probe601_aB: "A" },
     ];
     for (const extra of cases) {
       const r = spawnSync(process.execPath, ["-e", child], {
         env: { ...base, ...extra },
         encoding: "utf8",
       });
       console.log(Object.keys(extra).join(",") + " -> " + r.stdout.trim());
     }
     ```

     Output on Windows 11, Node 26.8.1:

     ```text
     Probe601_Name,probe601_name -> Probe601_Name=A
     probe601_name,Probe601_Name -> Probe601_Name=A
     Probe601_aB,Probe601_Ab -> Probe601_Ab=B
     Probe601_Ab,Probe601_aB -> Probe601_Ab=B
     ```

   - **POSIX casing probe (issue #601).** Save the script as `probe-posix.mjs` and run `node probe-posix.mjs <repo-root> <git-work-dir>`. The script spawns a child with two casings of one secret name and two different values. The child imports `redactAndClean`, `readableErrorText`, `logInfo`, and `runTestCmd` from `src/lib` and prints each output. `<git-work-dir>` is an empty Git repository for the snapshot of `runTestCmd`.

     ```js
     import { spawnSync } from "node:child_process";
     import { pathToFileURL } from "node:url";
     const [root, work] = process.argv.slice(2);
     if (process.argv[2] === "--inner") {
       const [, , , r, w] = process.argv;
       const m = (f) => import(pathToFileURL(`${r}/src/lib/${f}`).href);
       const { redactAndClean, runTestCmd } = await m("test-cmd.mjs");
       const { readableErrorText } = await m("error-message.mjs");
       const { logInfo } = await m("log.mjs");
       const upper = process.env.Probe601_Token;
       const lower = process.env.probe601_token;
       const names = Object.keys(process.env).filter((k) => k.toLowerCase() === "probe601_token");
       console.log("names in process.env:", names.join(","));
       const text = `cmd ${upper} and ${lower}`;
       console.log("command text:", redactAndClean(text));
       console.log("error text:", readableErrorText(new Error(text)));
       const logs = [];
       const orig = console.log;
       console.log = (...a) => logs.push(a.join(" "));
       logInfo(text);
       console.log = orig;
       console.log("log line:", logs.join("|"));
       const run = await runTestCmd({ command: `echo ${upper} ${lower}`, cwd: w });
       console.log("runTestCmd command:", run.command);
       console.log("runTestCmd tail:", run.tail.trim());
       const outputs = [redactAndClean(text), run.command, run.tail];
       console.log(
         "raw value left anywhere:",
         [upper, lower].some((v) => outputs.some((s) => s.includes(v))),
       );
     } else {
       const env = {
         PATH: process.env.PATH,
         Probe601_Token: "synthetic-upper-value-0001",
         probe601_token: "synthetic-lower-value-0002",
       };
       console.log("node", process.version, process.platform, process.arch);
       const r = spawnSync(process.execPath, [process.argv[1], "--inner", root, work], {
         env,
         encoding: "utf8",
       });
       process.stdout.write(r.stdout);
       if (r.stderr) process.stderr.write(r.stderr);
     }
     ```

     Output on macOS (Darwin 27.2.0 arm64), Node 26.11.1. The `[agent-loop] info` lines of `runTestCmd` are omitted:

     ```text
     node v26.11.1 darwin arm64
     names in process.env: Probe601_Token,probe601_token
     command text: cmd [redacted:Probe601_Token] and [redacted:probe601_token]
     error text: cmd [redacted:Probe601_Token] and [redacted:probe601_token]
     log line: [agent-loop] info: cmd [redacted:Probe601_Token] and [redacted:probe601_token]
     runTestCmd command: echo [redacted:Probe601_Token] [redacted:probe601_token]
     runTestCmd tail: [redacted:Probe601_Token] [redacted:probe601_token]
     raw value left anywhere: false
     ```

     The plain child `env` probe, which is the first script with `SystemRoot` removed, prints `Probe601_Name,probe601_name -> Probe601_Name=A,probe601_name=B` and `probe601_name,Probe601_Name -> probe601_name=B,Probe601_Name=A`. The child holds both casings, each with its own value, in insertion order.
7. **Writes to the work tree.** The runtime takes a snapshot before the command and another after it, and reports the diff: `workTreeChanged`, `changedPaths` (at most 20), and `changedCount`. The paths include the `<index>` and `<HEAD>` entries of `diffSnapshots`. The reviewer mutation check takes its baseline after the command, so the command's writes become that baseline and are not a reviewer mutation. The reviewed state therefore describes the tree after the command, and the report is the only record of the change. The runtime keeps both snapshots and does not reuse the after-command snapshot as the baseline, because reuse would blame a write by a process that the command left behind on the reviewer, and halt the run with a `MutationError` for a change that the reviewer did not make (decided 2026-10-11 by the repository owner, issue #738). The runtime compares the two snapshots instead and reports the paths that differ in `lateChangedPaths` (at most 20, `null` when a second cancel ended the after-command snapshot). The reviewer prompt shows it, and the field is absent when the turn ends before the baseline, for example on a cancel of the command. The field is advisory and never fails the turn. The prompt tells the reviewer to report the change in `Checks`, and the result carries it to the parent. A change never fails the turn. Ignored files are out of scope, as for every snapshot, so a cache under an ignored directory is not reported.
8. The result is advisory evidence, like the ADR 0011 status. It carries `advisory: true`, and the reviewer treats it as a report, not a verdict. The reviewer can still misreport it in `Checks`, so the runtime reports the result beside the response and a parent compares the two.
9. The command never fails a turn. A failing, timed-out, or unstartable command is a result. A snapshot failure and a cancel still end the turn, as they do for the mutation check.
10. The result is reported as `testRun` in three places: the reviewer prompt, the interactive envelope and `lastResult` in the state file, and the headless result prompt beside the response. A turn that ends in an adapter error, or in a fatal error after the command ran, keeps the result: the error envelope, `lastResult`, and the transcript event carry `testRun`, and a fatal error carries it as `err.testRun`. The runtime reads that result through `failedTestRun`. That function falls back to a `WeakMap` when the error cannot take the `testRun` property, for example a frozen error. The headless loop emits a `test-run` event with `fatal: true` when a fatal error carries a result, because that run ends with no result event, so the transcript keeps the result and the work tree compare. The headless CLI also prints that result in its error report on stderr, so a run with no `--transcript` still delivers it to the parent. A turn with no command carries no `testRun`. Partially superseded by [ADR 0263](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md): the reported `testRun` of a passing run holds no `tail`. The `turns` entry keeps the fixed shape of ADR 0008. The headless initial prompt tells the orchestrator that the run has a command and that it cannot set or change it.
11. The reviewer cannot run a targeted test or an ad-hoc probe, because it sees only the result of the whole command. Issue #421 (an opt-in workspace-write sandbox for the Codex reviewer) covers that need. The statement that the reviewer cannot run a targeted test or an ad-hoc probe no longer holds: [ADR 0040](0040-run-the-test-command-in-a-test-slot.md) tells the reviewer to run a targeted test, [ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md) routes that run through the wrapper with `--if-held`, [ADR 0019](0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md) adds a `workspace-write` opt-in for local tests and probes, and [ADR 0038](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md) runs a Codex reviewer with no sandbox by default.

## Consequences

- A read-only reviewer holds test evidence from an unsandboxed run, for any run, with or without a PR and with or without pushed state. A turn that gets no test slot has no test evidence ([ADR 0040](0040-run-the-test-command-in-a-test-slot.md)).
- The operator owns the command, so the runtime runs code that no model chose. The risk is the operator's own command line, and the flag is the only way to set it.
- A suite that changes the work tree is reported, and the reviewer reviews the changed tree. Those changes are not caught as a reviewer mutation, so the parent must read the report.
- The tail and the command text can still carry a secret that the exact-value redaction does not find. Keep secrets out of the suite output and out of the command text. [ADR 0327](0327-redact-values-of-variables-named-by-a-secret-segment.md) defines which variable names count as secret.
- Each reviewer turn pays for one full run of the command, up to the bound. A run that does not need the evidence omits the flag. A turn also waits for a test slot, and a turn that gets none runs no command ([ADR 0040](0040-run-the-test-command-in-a-test-slot.md)).
- Ignored files, and anything outside the work tree, are not compared.

## Alternatives

1. **Open the reviewer sandbox to run the suite**: it changes a sandbox setting and gives a model write access. Rejected.
2. **Let the orchestrator or the reviewer choose the command**: a model would pick what runs outside the sandbox. Rejected; the flag is the only source.
3. **Run the command without a shell**: it needs an argument parser per platform and rejects `&&` and environment prefixes. Rejected; the operator writes the command for the platform shell.
4. **Pattern-based redaction of secrets in the tail**: it misses unknown formats and rewrites ordinary text. Rejected; exact environment values are the one set the runtime knows.
5. **Take the reviewer baseline before the command and fail on any change**: a test that writes a cache would halt every run. Rejected; the change is reported, and the run goes on.
6. **Record the result in the `turns` entry**: it grows the fixed shape of ADR 0008. Rejected, as ADR 0011 rejected it for the status.
7. **Refuse a command that holds a secret-named environment value** (issue #431): it stops a command that the redaction already handles, and it misses a literal secret that matches no environment value. Rejected; redaction covers the same set without a refusal.
8. **Document that the command text is not redacted** (issue #431): the runtime already knows the exact values, so a known leak stays open for no gain. Rejected.

## Authors

Andro Marces

## Links

- [Issue #420: Run a --test-cmd before each reviewer turn and supply the result to the reviewer](https://github.com/andromarces/agent-loops/issues/420)
- [Issue #431: Decide how the runtime handles a secret in the --test-cmd command text](https://github.com/andromarces/agent-loops/issues/431)
- [Issue #497: Probe secret-name casing of the redaction on Windows](https://github.com/andromarces/agent-loops/issues/497)
- [Issue #601: Clarify the ADR 0017 child-env casing rule and probe the casing on POSIX](https://github.com/andromarces/agent-loops/issues/601)
- [Issue #342: Document that a Codex reviewer on Windows cannot spawn the test runner](https://github.com/andromarces/agent-loops/issues/342)
- [PR #429: Run an operator --test-cmd before each reviewer turn](https://github.com/andromarces/agent-loops/pull/429)
- Implementation:
  - Source: `runTestCmd` and `redactAndClean` in `src/lib/test-cmd.mjs`
  - Source: `redactEnvSecrets` in `src/lib/redact.mjs`
  - Source: `reportFailure` in `src/entrypoints/copilot.mjs`
  - Source: The error text in `src/lib/error-message.mjs` and `src/lib/log.mjs`
  - Source: `testRunLines` in `src/prompts/reviewer.mjs`
  - Source: The run and the `testRun` result field in `runChild` in `src/child-turn.mjs`
  - Source: The init field in `src/role/dispatch.mjs`
  - Source: The flags in `src/cli.mjs` and `src/lib/args.mjs`
  - Test: `tests/lib/test-cmd.test.mjs`
  - Test: `tests/lib/redact.test.mjs`
  - Test: `tests/runtime.test-cmd.test.mjs`
  - Test: `tests/role/index.test-cmd.test.mjs`
  - Test: `tests/cli*.test.mjs`
  - Test: `tests/prompts/`
  - Documented in `docs/orchestrator-instructions.md`
  - Documented in [Options](../docs/reference/usage.md#options)
  - Documented in [Interactive child dispatch](../docs/reference/role.md#interactive-child-dispatch-agent-loop-role)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0011: Supply the required-check status to the reviewer from the runtime](0011-supply-the-required-check-status-to-the-reviewer.md)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- Partially superseded by [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- Partially superseded by [ADR 0263: Omit the tail of a passing test run from model payloads](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md)
- Partially superseded by [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md)
- Partially superseded by [ADR 0327: Redact values of variables named by a secret segment](0327-redact-values-of-variables-named-by-a-secret-segment.md)
- Partially superseded by [ADR 0361: Mask a secret value without its final line break](0361-mask-a-secret-value-without-its-final-line-break.md)
- [ADR Index](README.md)
