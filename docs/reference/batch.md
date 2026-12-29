# Batch runs

`agent-loop batch start` owns one batch of issue, pull request, and task items for its whole life. It runs in the foreground and prints progress on stderr. It returns one JSON summary on stdout when every selected issue is terminal, when an owner decision is pending, or when the batch is interrupted. There is no daemon and no detached supervisor. [ADR 0106](https://github.com/andromarces/agent-loops/blob/main/adr/0106-foreground-batch-scheduling.md) is the design.

## Commands and settings

```bash
agent-loop batch start --repo <main work tree> --issue 1709 --issue 1710 \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch start --repo <main work tree> --items-file items.json \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch start --repo <main work tree> --from-audit <audit id> \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch status [--batch <id>] [--full]
agent-loop batch resume --batch <id>
agent-loop batch answer --batch <id> --decision <decision id> --option <key>
agent-loop batch stop --batch <id> --item <item id> [--reason <text>] \
  [--keep-claim | --release-claim]
agent-loop batch set-task --batch <id> --item <item id> \
  (--task <text> | --task-file <path>)
agent-loop batch remove --batch <id>
```

`start` requires `--repo` (the main work tree, never a linked one), one item source, `--orchestrator`, `--worker`, `--reviewer`, `--loops` (1 to 64), and `--max-steps`. The item source is explicit `--issue <n>` entries (launch order, duplicates refused). The other forms are a `--items-file <path>` JSON list, or `--from-audit <audit id>` for the frozen set of a finished audit. Two sources together, and a command with none, are refused. It accepts `--base`, `--work-tree-root`, `--skip-adr <n>` (repeatable), `--task-template`, `--require-specification`, `--trial-merge`, `--trial-merge-all`, `--setup-cmd`, `--setup-timeout`, `--test-cmd`, `--test-cmd-timeout`, `--timeout`, `--reviewer-sandbox`, `--worker-no-shell`, `--worker-no-browser`, `--no-copy-local-files`, the `--<role>-model` and `--<role>-effort` flags, `--fallback-worker-model`, and `--fallback-reviewer` with an optional `--fallback-reviewer-model` and `--fallback-reviewer-effort`. `--worker-no-shell` denies the built-in process-launch tools of every worker turn through the worker CLI's own flag or config ([ADR 0247](https://github.com/andromarces/agent-loops/blob/main/adr/0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md), OpenCode limit: [ADR 0404](https://github.com/andromarces/agent-loops/blob/main/adr/0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md)). It is accepted for `--worker claude`, `--worker copilot`, and `--worker opencode`, and refused before any state write for `codex`, `agy`, `muse`, and any other worker CLI. A review-only item runs no worker turn, so its child receives no flag. The value is stored in the batch settings and passed to each child as `--worker-no-shell`; `batch resume` rebuilds it from the stored settings, and a state written before the setting reads as off. `--worker-no-browser` denies the browser access of every worker turn through the worker CLI's own flag or config ([ADR 0249](https://github.com/andromarces/agent-loops/blob/main/adr/0249-accept-the-worker-browser-policy-on-the-headless-command-and-batch-runs.md), OpenCode limit: [ADR 0404](https://github.com/andromarces/agent-loops/blob/main/adr/0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md)). It is accepted for `--worker claude`, `--worker copilot`, and `--worker opencode` ([ADR 0250](https://github.com/andromarces/agent-loops/blob/main/adr/0250-enforce-the-browser-policy-on-opencode-workers.md)), and refused before any state write for `codex`, `agy`, `muse`, and any other worker CLI. A review-only item runs no worker turn, so its child receives no flag. The value is stored in the batch settings and passed to each child as `--worker-no-browser`; `batch resume` rebuilds it from the stored settings and keeps the stored value, a state written before the setting reads as off, and a resume names no settings flag. Each loop child that sets `--worker-no-shell` or `--worker-no-browser` applies the startup file guard ([ADR 0317](https://github.com/andromarces/agent-loops/blob/main/adr/0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)): it captures one immutable baseline after any copy of ignored local files and persists it strictly to the transcript before its first agent process (only when `--transcript` is set; without `--transcript` the baseline stays in memory and the run cannot be continued), then refuses later processes until changed paths are restored (a refusal, read error, or parse error found before the turn charges no step; one found at the spawn keeps the step charged, whatever caused it; outside every loaded plugin or other digested directory (ADR 0317), marketplace refresh timestamps, catalog display fields (`MARKETPLACE_CATALOG_DISPLAY_KEYS` in `src/lib/startup-file-guard.mjs`), unselected catalog entries, and CLI clone directories (`marketplaces/` and `repos/`) do not refuse; a plugin named by a settings file, marketplace, install record, or OpenCode config entry that covers the work tree root or an ancestor refuses start until you uninstall the plugin and remove each setting that enables it, or run in a work tree outside its directory; for an OpenCode config entry, remove the plugin entry from that file instead). `--no-copy-local-files` turns off the [copy of local files](harness-entry-points.md#local-files-in-a-linked-work-tree) ([ADR 0332](https://github.com/andromarces/agent-loops/blob/main/adr/0332-let-a-batch-turn-off-the-copy-of-local-files.md)). The value is stored in the batch settings. When it is on, every child receives the flag, in every mode, review-only included, and without it no child does. `batch resume` keeps the value, and a state without the field reads as copy on. The remaining values keep their headless defaults, and every supplied value goes through the headless parser.

`--isolate-roles <list>` denies MCP servers, skills, and slash commands on each named Claude role turn. A named orchestrator or reviewer keeps only Bash, Read, Grep, and Glob, and on Windows also PowerShell. A named worker keeps every built-in tool, and `CLAUDE.md` files still load. The list accepts `orchestrator`, `worker`, and `reviewer`. Each named role must run the `claude` CLI, the only CLI with a verified isolation form. A named role on `muse` is refused, because no isolation form for Muse Code is verified (ADR 0400).

`batch start` refuses a named role with another CLI. A named reviewer also refuses an unverified `--fallback-reviewer` CLI at start. The batch stores the list and passes it to every child in every mode, review-only included. `batch resume` keeps the stored value, and an older manifest without the field reads as none.

`--context-limit-tokens <n|off>` sets the [context limit](usage.md) of every role of every loop. The default is 200,000, the minimum is 100,000, and `off` passes no setting. The batch stores a named value and passes it to every child, also on a resume and on a fallback model. An operator `CLAUDE_CODE_AUTO_COMPACT_WINDOW` wins over the default, but not over a named flag, except in one [nested run case](usage.md). Copilot CLI, Antigravity, and Muse Code are not covered, and the start warns once. `batch start` accepts it.

`--items-file` holds a JSON list of items `{ kind, number | text, mode, task, id }`. `kind` is `issue`, `pr`, or `task`. `mode` is `work-first`, `review-first`, or `review-only`, the same values as the single-task `--mode`. The default is `work-first` for an issue and for a task, and `review-first` for a pull request. `task` replaces the task template for that item only, and renders the same placeholders as `--task-template`. A `task` item needs a short unique slug `id`, and its task text in `text`.

- Each item `task`, item `text`, and `--task-template` stops at 65,536 UTF-8 bytes at intake. An item `text` at 65,536 bytes passes intake. The largest `text` that renders a 65,536-byte task starts, and delivery text counts toward that size. A rendered task over 65,536 bytes fails its loop before setup and child, while one at 65,536 bytes starts. The rendered check runs at each launch, and the appended ADR rule counts toward it. A task over 8,192 bytes reaches the child through `--task-file` and a private store file.

A missing, malformed, or duplicate identity, an unknown kind or mode, and a malformed item each exit 2 before any state write. A `task` item runs on branch `batch/<batch id>/task-<id>` in the work tree `task-<id>`. In `work-first` and `review-first`, its worker pushes that branch and opens one pull request whose body states the task and holds no closing keyword. The loop then ends through `--require-ci` for that pull request, or through the [head compare](usage.md#compare-head-and-an-undeclared-pr) when its rulesets are unreadable.

`--base` defaults to the remote default branch and is refused when `origin/<base>` does not exist. When a completed read reports no symbolic `refs/remotes/origin/HEAD`, the default is `main`; any other failure of that read, a timeout included, refuses the start. `--work-tree-root` defaults to `<repo parent>/<repo name>-batch-<batch id>`. A root inside any Git work tree, or one the batch cannot write, is refused. A batch that moves into `completed` or `failed` removes the root when it is empty and its recorded path is the derived default; a root passed with `--work-tree-root` otherwise stays. A resume of a batch that had already ended does not remove the root.

The task template and a per-item `task` accept `{issue}`, `{title}`, `{branch}`, `{repo}`, and `{repoSlug}`. `{issue}` is the item number, or the identity `task-<id>` for a free-text task. `{title}` is the loop title, or the item text for a free-text task. `{branch}` is the loop branch. `{repo}` is the canonical path of the main work tree named by `--repo`, so `--repo .` renders that absolute path rather than `.`. `{repoSlug}` is the GitHub `OWNER/NAME` of the `origin` remote, which is the remote that the base branch is read from, so a `gh ... --repo` argument needs `{repoSlug}`. The batch parses the origin URL to a `[HOST/]OWNER/NAME` selector before any `gh` read, so its userinfo, which can hold a credential, stays out of every `gh` argument, error, log line, and task. It reads `{repoSlug}` with `gh repo view <selector>` before launch when the template or a per-item task names it, under the same 60-second read bound as other batch `gh` reads. A failed read exits 2 before any state write. Start and resume have no SIGINT handler before this read, so an interrupt there uses Node's default handling and writes no state. A single-brace placeholder renders its value. A doubled brace renders one literal brace, so `{{mg}}` renders `{mg}` and `\d{{2,4}}` renders `\d{2,4}`; the text an escape produces is never read again as a placeholder, and neither is a substituted value that holds braces. An unknown single-brace placeholder is a usage error whose message names the escape. An escaped `{{issue}}` is literal text and does not satisfy the `{issue}` requirement. A lone `{` or `}` with no pair stays literal. A template without `{issue}`, when an issue item uses it, is a usage error; a per-item `task` needs no `{issue}`. For a free-text task, `{issue}` is its identity `task-<id>`, and `{title}` is its text. The default issue template names the issue, the branch push, and the closing pull request. A pull request item uses a review-oriented default template, and a task item delivers its own text plus the push and pull-request instructions.

When the batch has an issue or task item in `work-first` or `review-first`, `start` fetches every `origin` branch into the remote-tracking refs without overwriting `FETCH_HEAD`, then reads every remote-tracking branch of `origin`. When the base branch holds at least one `adr/NNNN-*.md` file, it also reads the open pull request list of the repository that `origin` names. It resolves the slug and host from the URL that `git remote get-url origin` prints, with `url.<base>.insteadOf` rewrites applied; that is the first URL, the one `git fetch origin` reads when origin holds more than one. It pins every call to that host, so `gh repo set-default` cannot name another repository and a rewritten shorthand resolves to the repository the fetch reads.

The read takes two complete passes and accepts only when both passes give the same numbers with the same head repository and head SHA; it reads the page after a short page to prove that page was last, and it retries up to three attempts. It counts each fork head through `refs/pull/<n>/head`, fetched into a temporary ref whose name is unique to the reservation call and removed after the read. The run signal is checked before each list pass, fork fetch, and tree read; the cleanup still runs. A same-repository pull request is counted through its `origin` branch and gets no `refs/pull` fetch.

The batch then reserves the next number above the highest, in launch order, for each such item. `--skip-adr <n>` is repeatable and leaves the highest unchanged: the batch steps over each listed number, consecutive ones included, and a number at or below the highest has no effect. It is a launch-time option and is not stored in the batch settings; `resume` keeps the stored `adrNumber` values. A pull request item and a `review-only` item get none. A base branch with no ADR file reserves nothing, and the reservation makes no GitHub call. The batch reserves ADR numbers only; `docs/orchestrator/shared-tracking-artifacts.md` covers other sequential identifiers through the orchestrator's per-run reservation, and this repository declares none.

The number is stored as `adrNumber` in the frozen item and the loop checkpoint, so `resume` and `set-task` keep it. The loop task ends with one rule line that names the reserved number, says to use only it and to add no ADR when the change does not need one, and names the possible `adr/README.md` row conflict with a sibling loop under `open`.

A failed fetch, ref list, or tree read; an unreadable repository location; an unstable or incomplete open pull request list; a failed fork-head read; and a temporary ref that cannot be removed each exit 2 before any state write. The message names the read or the leftover ref and holds no raw Git stderr, raw `gh` stderr, absolute path, or URL credential. A canceled list or fork-head read keeps its cancel, so `SIGINT` exits 130 with no state write and no new fork fetch. A cancel with a failed temporary-ref removal keeps exit 130 and logs one warning that names the leftover ref. [ADR 0217](https://github.com/andromarces/agent-loops/blob/main/adr/0217-reserve-the-adr-number-of-each-batch-loop.md) is the design, [ADR 0220](https://github.com/andromarces/agent-loops/blob/main/adr/0220-count-the-adr-numbers-of-fork-pull-request-heads.md) extends its read scope, and [ADR 0294](https://github.com/andromarces/agent-loops/blob/main/adr/0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md) adds the skip option.

`--max-steps` is required. A duplicate or conflicting sandbox flag and a runs root inside any Git work tree are also refused. An unknown model or effort value logs one warning. `--timeout 0` passes no timeout to each headless child.

`--fallback-worker-model` names the model that replaces the worker model after a worker turn returns `refusedModel` or `quotaResetAt`.
It also names the model the worker switches to after repeated `--timeout` worker turns.

It keeps the worker CLI and worker effort of the batch.
It is validated like `--worker-model` and accepted only for a worker CLI whose adapter reports a refused model.
It is refused with exit 2 before any state write when it matches the primary worker model or conflicts with the OpenCode effort pair.
For OpenCode, `<provider>/<model>#<variant>` and `<provider>/<model>` are the same model for that comparison and for the refused-model set.

It is stored in the batch manifest and shown by `batch status`, and `batch resume` reuses it.
The batch passes `--fallback-worker-model` only to a non-review-only child when the fallback is usable.
The fallback must differ from the model that child launches with under the shared comparison.

After two worker turns in a row end by `--timeout` in one headless loop, the child switches the worker model to `--fallback-worker-model` when one is usable, keeps the worker CLI and effort, starts a new worker session with the init task and an uncommitted-edits note, and keeps the steps, branch, and pull request. The transcript records the fallback model in `roles.worker.model`. A timeout records no refused model and changes no other loop. Any other worker result resets the timeout count, a reviewer turn neither counts nor resets it, and a switch resets it. A non-empty `mainWorkTreeChanged` or no remaining step prevents the switch. Without the flag, or when no usable fallback remains, the loop changes no model or session. The child emits the timed-out turn's result event, then writes the switch to its transcript, then reports the switch or count over its Node IPC channel. A failed transcript write warns, and the child still runs on the fallback and reports the switch. A continuation from that transcript continues on the fallback model. The pending mark clears when a worker turn that received the timeout note returns; when a run ends before its transcript records that return (an interrupt during the turn, a fatal error, or a hard kill), the continued run sends the note again, and the note is still correct for the unfinished or unrecorded turn. The supervisor prints `issue <n>: <count> worker timeouts in a row; continuing with the fallback worker model <model>` or `issue <n>: <count> worker timeouts in a row; the worker model is unchanged`, sends one desktop notification per streak at count 2, and records `fallbackWorkerUsed` and `fallbackWorkerModel` on that loop only when the child switched.

`--fallback-reviewer` names the CLI that can continue a loop after a proven provider-safety abort of its reviewer turn. `--fallback-reviewer-model` and `--fallback-reviewer-effort` set its model and effort, and they are validated like the primary reviewer flags, including the OpenCode pair rule. A fallback model or effort without `--fallback-reviewer` is refused, and so is a fallback whose CLI and model equal the primary reviewer's.

A stored `--reviewer-sandbox` of `read-only` or `workspace-write` with a non-Codex fallback is refused, and the refusal names `--reviewer-sandbox`. The same refusal applies to a continuation only after the provider-safety refusal; a reviewer CLI or model change without that stored refusal is refused with exit 1. A `none` sandbox is not passed to a non-Codex fallback launch and is cleared on the allowed continuation switch. The settings are stored in the batch manifest and shown by `batch status`, and `batch resume` reuses them.

A loop's final attempt can end aborted on a reviewer turn that holds `"refusal": "provider-safety"`. Live settlement of that proven abort can select one relaunch with a configured unused fallback, for the same task. That relaunch is a [continuation](#launch-and-continuation-checks). A refusal marker with no abort selects nothing. A refusal in an earlier `continued` segment selects nothing. A refusal followed by a later child turn selects nothing.

The relaunch keeps the work tree, branch, transcript, and remaining steps. It runs the fallback reviewer in place of the reviewer through the normal reconcile and resume path. It keeps the loop's slot until the fallback child settles.

When reconcile does not return `resume`, or no steps remain, the loop keeps that result and records no used fallback. The loop records `fallbackUsed` and `fallbackReviewer` only after the fallback child starts. `batch status` shows both fields. A capacity error, another abort, and a run with no reviewer fallback keep the failed loop, except after a replaced task abort (ADR 0381). The headless run itself still aborts on the refusal.

An abort recorded by a replaced task does not fail the loop (ADR 0381). The new task keeps its remaining steps, transcript, work tree, branch, and pull request. It never uses a reviewer fallback that was only reserved for the former task. A fallback reviewer that already ran for the former task stays selected. Its own refusal selects no other fallback. A former main work tree change still runs its owner stop first.

A recorded exit 1 with no abort action keeps its failure on resume and normal child finish. So does a recorded exit 2. A main work tree stop, pending or undelivered, is an exception to both.

A pending live `set-task` keeps its ordinary relaunch path for those exits. A pending live settlement at zero budget records an accounted refusal and reports `step-budget-exhausted`. On the continuation path, an unavailable model or an abort failure reports before `step-budget-exhausted`. A missing replacement proof keeps the present result.

An OpenCode worker turn that reports a `provider.rate-limit` retry wait above 300000 ms ends at once (ADR 0380). Its error envelope carries `quotaExhausted: true` and `quotaResetAt` with the ISO reset time. The message names the rate limit, model, and reset time and no provider text. A bounded wait keeps the present result, and the turn still charges its step.

A loop whose final aborted attempt ends after a worker turn with `quotaResetAt` records the configured model and reset time in the manifest. The record sits apart from `refusedWorkerModels`. When the transcript accounts for every attempt, a [continuation](#launch-and-continuation-checks) can select a usable `--fallback-worker-model` at final admission. It stays on the same transcript, work tree, branch, and pull request. It gets the kept-edits note of ADR 0299 when edits were kept. A main work tree change takes the owner stop first.

At final admission, a main work tree change takes the owner stop first, also with no remaining step. After it, no remaining step ends the loop `failed` with `step-budget-exhausted` and asks no rate-limit question. Otherwise an unanswered rate-limit stop without a usable fallback stops `needs-owner` with reason `worker-rate-limited`. The evidence names the model and reset time, and the decision offers `resume` and `abandon`.

A `resume` answer keeps the uncommitted edits and selects a [continuation](#launch-and-continuation-checks) of the same loop. At final admission, it uses a usable fallback first and a transcript model not recorded as refused next. Otherwise it fails naming the refused model with no spawn, asks no question, and keeps the work tree and edits.

A `resume` answer acts only on the stop it answers, by decision, attempt, and task digest. An `abandon` answer ends the loop, also after `batch set-task` replaced the task of the open question. A normal return before the spawn keeps it. An unreadable transcript, pull request declaration, decision record, or store can repeat the question.

The batch prints a rate-limit owner line when final admission records the `worker-rate-limited` decision. It names the loop, model, reset time, and next action. A continuation line prints after the child that continues after the stop spawns. It names that child's model. An abandon answer prints no line.

A fresh queued item uses a usable fallback while its primary model is refused or rate limited. With a rate-limited primary and no usable fallback, it starts on the primary, and its own stop follows the owner rule. A refused primary with no usable fallback skips the item, also when it is rate limited. A malformed manifest entry is ignored with a warning.

When a loop's final attempt ends aborted on a worker turn with `refusedModel`, the batch records the configured worker model.
The configured model comes from the attempt transcript `roles.worker.model`, with null for the CLI default.
It never uses a loop checkpoint field or the refusal message model as the source.
A retirement message that omits the provider still matches the configured model.
A null entry is stored and compared as its own refused model.
With another usable `--fallback-worker-model` set, an accounted refusal can select it for a [continuation](#launch-and-continuation-checks) of that loop on the same transcript and pull request.

A main work tree change in the same worker result takes the owner stop first (ADR 0282).
This holds with or without a usable fallback.
A refused stop gate keeps `failed` with reason `aborted`.
After an owner `resume`, the loop can use the fallback model, or fail naming the refused model.

An accounted final aborted worker turn with `transient: "no-route"` can select a usable fallback for a [continuation](#launch-and-continuation-checks).
It records no refused model, so fresh queued items still start with the primary model.
A main work tree change keeps the owner stop, and a fallback unusable before the final read starts nothing.
The pre-spawn selection checkpoint records the reviewer selection it launched with.
The worker model comes only from the transcript.

A fallback reviewer or worker child records `fallbackUsed`, `fallbackReviewer`, `fallbackWorkerUsed`, and `fallbackWorkerModel` only after it starts.
`batch status` shows those fields.

After a primary refusal or rate limit, each fresh queued item (`attempts` 0) uses a usable fallback while the primary is refused or rate limited.
With a rate-limited primary and no usable fallback, it starts on the primary and its own stop follows the owner rule.
A refused primary with no usable fallback skips the item, also when it is rate limited.
A fresh item whose primary model is refused and whose fallback is refused too is skipped naming the fallback model.
A loop with an earlier attempt is never skipped or changed by another loop's refusal.
It continues with the model of its own transcript.

Its own accounted final abort on a worker refusal, no-route turn, or rate-limit turn with `quotaResetAt` can grant fallback.
Its own two consecutive worker timeouts in the running child also grant fallback.
The last launch writes the selection checkpoint, then rereads the stored refused models and pending stop or control request.
It then decides the selected model and spawns the child with no await between decision and spawn.
The selection checkpoint records the reviewer selection only, and the transcript is the only source of the worker model.
A stop request or refusal from that read prevents the spawn and restores the correct checkpoint state.

A write by another supervisor after that read is not seen.
A new-item skip removes its work tree only through the normal cleanup checks for identity, ownership, cleanliness, claim, and lock.
The checkpoint keeps the work-tree reference when cleanup keeps the tree.
A late skip never sees a resumed work tree and never removes earlier work.
It records its cleanup result in the loop `cleanup` field, so the summary and `batch status` show the full reason.
The recorded cleanup reason has secret environment values redacted.

A stop, refusal, or spawn error before the child starts restores the whole former checkpoint.
An absent report stays absent.
For a refusal, a missing or refused fallback keeps the failed result and names the refused configured model.
No fresh queued item launches with a refused model.
Each such item ends `skipped` with skip reason `worker-model-unavailable` and a reason naming the unavailable model.
Running loops and loops with earlier attempts are not stopped or skipped by another loop's refusal.

A `review-only` item runs no worker, so no worker model refusal skips it (ADR 0274, ADR 0276). It still needs the [launch checks](#launch-and-continuation-checks).

After a former task's accounted worker refusal, the replacement records the refusal and can use the usable fallback. With no usable fallback, the loop keeps the worker refusal failure. An accounted former no-route failure can use the usable fallback or the same model. A no-route fallback refused before admission falls back to the transcript model. A refused transcript model keeps the failed result when no usable fallback remains. After a main work tree stop, the replacement model rule runs after the owner answer.

After a former rate-limited turn, the replacement follows the rate-limit rule above and asks its own owner question.

A review-only replacement needs no worker model and ignores worker model refusals.

A continued run keeps the exact reviewer CLI, model, and effort by default. After a final aborted attempt ending in that reviewer refusal, the reviewer CLI or model can change with its effort. An effort-only change stays refused. The changed reviewer starts a new session with the init task. The change is recorded in `cliChanges` and `modelChanges` as `role set-model` records it (ADR 0183, ADR 0026).

For manual `--continue-from`, the latest worker invocation decides. When its result holds `refusedModel`, `transient: "no-route"`, or `quotaResetAt`, the worker model can change. The same worker CLI and effort stay. The changed worker starts a new worker session on the same transcript. A later worker invocation without a result, or a result without these fields, closes the exception. Any other worker change stays refused, and the change is recorded in `modelChanges`.

The orchestrator role, the other worker fields, and the cwd check keep the exact equality rule.

Every refusal of a setting happens before a claim, work tree, checkpoint, or child exists, and exits 2.

## Push permission

`batch start` and `batch resume` read the push permission of the active `gh` account at most once, from the `origin` repository on its host. The check runs before any claim, work tree, or child. When `permissions.push` is `false`, the command names the repository and the missing permission and exits 2.

From the start of the check, a refused command, or one canceled during the check, takes no lock or lease and writes nothing. It launches no child, and the stored manifests, claims, and answers stay as they were. An account that can push can then resume the batch. The other sections of this page describe a command that this check does not end.

The check is not the first action of a resume. When the only open work waits for unanswered or unreadable decisions, the resume first probes the loop lock of each. That idle probe can take and release a loop lock, and it can remove a stale one. If it finds no held lock, the resume ends with no check.

A failed read is not a refusal. A spawn error, a nonzero exit, a timeout, empty output, or a non-boolean value logs one warning, and the batch continues. One time limit covers the origin lookup and every `gh` call of the check.

A `review-only` item pushes nothing, so a command with only such items skips the check. A resume skips it when no loop can still launch a child. A succeeded loop, and a loop with a recorded `abandon` or `skip` answer, launch none. A loop with an unanswered decision can still launch.

A cancel during the check exits 130 with the interrupted summary, on start and on resume.

`github.com` and `*.ghe.com` are GitHub hosts. Any other host is read only when `gh auth status --hostname <host> --no-refresh` reports an account for it. An unconfirmed host, such as a GitLab host, gets no permission read and no warning. An Enterprise host that `gh` does not list is therefore not checked. `gh` older than 2.103.0 rejects `--no-refresh`, so it confirms no host.

For an `origin` that names no `host/owner/name` repository, the command reads no permission. [ADR 0401](https://github.com/andromarces/agent-loops/blob/main/adr/0401-refuse-a-batch-whose-github-account-cannot-push.md) holds the rule.

## Host sleep

`batch start` and `batch resume` hold a system sleep assertion until the command ends. The assertion is `caffeinate -i -w <pid>` on macOS, `systemd-inhibit` on Linux where present, and a `SetThreadExecutionState` helper on Windows that runs through `cmd.exe` and exits shortly after the command ends. A host that cannot take one logs one warning and continues. A headless `agent-loop` run, `agent-loop role dispatch` (also the default operation), and `agent-loop role wait-checks` hold the same assertion. The other `role` operations start no helper.

When a child turn times out, macOS logs the part of the turn window that the host spent asleep, read from `pmset -g log`. Linux and Windows log that the asleep time is not known.

## Selection and eligibility

The runtime selects no item. The skill resolves the request into explicit `--issue` numbers, an explicit `--items-file` list, or the frozen set of a finished audit with `--from-audit <audit id>`. That set is frozen at `start`. A later resume reads the same set.

An issue or pull request opened after `start` is never added, and an item removed from the set is not replaced. A mixed request such as "work on every item of my local list, and review every open pull request" is resolved by the skill. The result is one `--items-file` list: each local item becomes a `task` item with its own slug, and each pull request becomes a `pr` item. The runtime adds no query selector such as "all open pull requests".

`--from-audit` reads the frozen set of an audit in the `created` state, in the stored order, without sorting or dedupe. It refuses with exit 2 before any state write when the audit is unknown, unreadable, running, paused, `needs-owner`, or interrupted. It also refuses an audit that has a `pendingCreate` write that was not reconciled, or one that holds a `created` entry outside its frozen set. It refuses an audit that belongs to another repository, or has an empty, malformed, or duplicate set. The audit command never starts a batch, and the batch command never starts an audit. [ADR 0119](https://github.com/andromarces/agent-loops/blob/main/adr/0119-start-a-batch-from-the-frozen-issue-set-of-a-finished-audit.md) is the design.

The launch path can refresh one item. Except for a setup retry whose checkpoint is still `failed`, that refresh can skip it with one named reason. A `batch resume` recovery reads no eligibility. The reasons are:

- an issue keeps the reasons `closed`, `blocked`, `claimed`, and `closed-by-open-pr`. An issue that is actually a pull request number is skipped as `is-pull-request` and never launched as new work. `not-specified` applies only with `--require-specification`; without it an issue with no `## Acceptance` heading launches.
- a pull request item reads its state, fork flag, and head. A closed or merged pull request is skipped as `pr-closed`. A head in another repository is skipped as `pr-head-foreign` in `work-first` and `review-first`, and runs in `review-only`. A head that differs from the head frozen at start is skipped as `pr-head-moved`, and the reason names both heads. This head check and the fetched-head check below do not run for a loop that has its own work tree and a counted attempt. A live claim of another batch skips it as `claimed`.
- a task item checks only its claim.
- `eligibility-unverified`: the read failed, or returned an unreadable value.
- `worker-model-unavailable`: the worker model selected for a fresh item was refused by the provider in this batch, so a queued item that runs a worker ends `skipped` with the model named. A loop with an earlier attempt continues on its own transcript model. This reason does not skip a `review-only` item.

A pull request item runs in a work tree on its head branch in every mode. The head is fetched through `refs/pull/<n>/head` into a temporary ref unique to the call, whose deletion is attempted on every exit path, so a concurrent fetch in the main work tree cannot change the commit it reads. The delete waits at most 5000 ms for the packed-refs lock; a delete that still fails logs one warning that names the leftover ref and its exit code or the timeout, and the plan keeps its outcome. A fetched commit that differs from the head frozen at start skips the item as `pr-head-moved`. A missing local branch is created at that head. A branch at the head or behind it is used, with a fast-forward in the second case. A branch with commits the frozen head lacks is skipped as `pr-branch-diverged`.

One checked out in another work tree is skipped as `pr-branch-checked-out`. No branch is forced or reset.

On resume, a moved head is accepted when the transcript records it from a worker or reviewer turn, and the local head equals it. A push of a proven killed worker turn is also accepted when the local head equals or contains it. In both cases, the frozen head must be an ancestor of it. A `review-only` item accepts no moved head. [Interruption and resume](#interruption-and-resume) states the proof of a killed turn.

Any other move stops as `needs-owner` with a reason that names both heads. One killed turn case differs: the local head equals or contains the current head, which descends from the frozen head. If only the ancestry proof of that turn fails, the reason names that failure instead.

`work-first` and `review-first` pass `--pr` and `--require-ci` for that pull request, and a worker correction is pushed with `git push -u origin <branch>`. When the gate read returns `rulesets-unreadable`, the child gets `--compare-head <n>` instead, with no `--pr` and no `--require-ci` (ADR 0186). `review-only` passes none of `--pr`, `--require-ci`, and `--require-accept`, and the loop finishes after its reviewer turn. A `review-only` item ends `succeeded` after that turn, and its report records the reviewer verdict, findings, blockers, notes, and deferred items in separate fields. A `reject` is information, not a failure. A pull request item whose head is in another repository runs on a local branch at the pull request head in `review-only`.

Except for a setup retry whose checkpoint is still `failed`, a failed batch-wide read pauses the queue. The unread issues stay `queued`, and the next `batch resume` resumes them. The launcher records no skip or pause for a failed or unreadable read that it handles after an observed interrupt ([ADR 0418](https://github.com/andromarces/agent-loops/blob/main/adr/0418-record-no-eligibility-outcome-for-a-read-that-an-interrupt-cancels.md)). The skip report is part of the summary and the checkpoint.

### Launch and continuation checks

Each launch, relaunch, and continuation that this page describes needs the checks of its route. A check can fail, skip, hold, or pause a loop, and then no child starts.

The launch checks run in this order:

1. The queue is not paused, and a loop slot is free.
2. A loop with an earlier attempt passes the main work tree stop gate.
3. A loop with no attempt passes the worker model refusal rule, except a `review-only` item.
4. The loop passes [eligibility](#selection-and-eligibility).
5. The loop holds its claim.
6. The work tree passes its checks, with [reconciliation](#github-reconciliation) for recorded work outside a `resume` answer.
7. The task is within its size limit.
8. A pending `--setup-cmd` succeeds.
9. Final admission passes.

The continuation checks run in this order:

1. A loop with an attempt has a readable transcript.
2. The pull request that the transcript declares is readable.
3. The main work tree stop gate passes.
4. The [recorded exit](#failure-isolation-and-cleanup) permits a child. A proven hard kill needs no recorded exit.
5. Steps provably remain.
6. Reconciliation returns `resume`.
7. Kept edits and a worker refusal fallback have the claim.
8. The task is within its size limit.
9. Final admission passes.

Final admission runs last. It checks control requests, then the Claude session, the task file, the claim on kept edits, and the worker model. A `review-only` item skips the worker model check.

Each route takes these checks:

- A queued loop takes the launch checks under `batch start`, and under `batch resume` with no transcript, attempt, or answer.
- A setup retry takes the launch checks. An eligibility refusal leaves a still-`failed` checkpoint unchanged. A queued retry follows the queue rules and can record a skip.
- A relaunch after an abort in a live batch takes the continuation checks. The loop keeps its slot, so it needs no free slot.
- A replaced task with no proven abort is queued again. `batch start` gives it the launch checks, and `batch resume` recovers it.
- A `resume` answer under a live `batch start` takes launch checks 1 through 6, then the continuation checks. It runs no setup command.
- A `batch resume` recovery takes the continuation checks, also for a requeued `waiting` loop with recorded work.

A recovery also needs an unpaused queue, a free or own slot, and no other resume on the loop. It waits for a live recorded child, and it applies a pending control request instead. A `needs-owner` loop needs an applied `resume` answer. A recovery reads no eligibility and acquires no new claim.

## Loop slots and test slots

`--loops` bounds live headless runs of one batch. It is not machine-wide. A free slot is filled from the frozen set in order. A run holds its slot until it is terminal or the batch stops. A `needs-owner` loop becomes a pending decision and releases its slot once no recorded child process is live. A `waiting` loop holds no slot.

Every `--test-cmd` run still passes through the machine-wide test slot, whose default count is 1. Two loops can therefore run together while their full suites serialize. The slot keeps no arrival order, so a second batch on the host can use up the whole slot wait of a turn, and the turn then runs no test. The exit 75 line, or the `slot-timeout` summary of a `--test-cmd` run, names the last holder that the wait saw, when it saw one ([test slot](test-slot.md)).

## Owner decisions

A loop that stops as `needs-owner` records a pending decision. The decision has a unique id, the reason, the evidence, two option keys, and one recommendation. A normal state offers `resume` and `abandon`, and recommends `resume`, or `abandon` where no manual step passes the stop. A loop whose step count cannot be proven offers `abandon`, which is recommended, and `skip`. A loop that exits 4 offers the normal options under reason `pr-head-unresolved`. A loop that a changed main work tree stopped offers the normal options under reason `main-work-tree-changed`, and its evidence names the changed paths.

Each `needs-owner` reason of reconciliation, work tree verification, the claim checks, and the held-session stop has a step. A reason of another source has none. `batch status`, the `status` view, and the notification render the step from the reason, the loop checkpoint, and the decision evidence. A decision stores no step, so a decision of an earlier version shows one too.

A step names the state that `resume` needs. It holds a command only when that command cannot lose work, so it is not a full Git tutorial. No step rewrites a shared branch.

Where no manual step passes a stop, the step says so, and `abandon` is recommended. The notification text has a 500-character bound, and the answer command stays whole inside it. The head, the option list, the reason, and the step are shortened around the command. `batch status` holds the full step.

`batch status` shows the decision state, the option keys, and the recommendation. A pending decision keeps its work tree, transcript, and remaining budget. It holds no loop slot once no recorded child process is live. An `interrupted` or `needs-owner` transition leaves any existing claim in place.

`agent-loop batch answer` binds one listed option to one decision. The answer file is created with no overwrite, so two answers to one decision have exactly one winner. An unknown batch, an unknown decision, another batch's decision, an answered decision, and an unlisted option exit 2 and write nothing.

An answer of `resume` puts the loop back in the queue, and `batch resume` attempts its [continuation](#launch-and-continuation-checks) with the remaining budget. An answer of `abandon` ends the loop as `failed` with reason `owner-abandoned` and can request the [release of its own claim](#claims-and-checkpoints). An abandon of a `main-work-tree-changed` loop ends it as `failed` with reason `aborted`, the reason its stop recorded. An answer of `skip` ends it as `skipped` with reason `owner-skipped` and can request that release too. A malformed decision or answer fails closed and is reported.

## Stopping one loop or replacing its task

`agent-loop batch stop --batch <id> --item <item id>` stops one item of a running batch and leaves every other loop running. `--item` is the identity that `batch status` shows: an issue number, `pr-<n>`, or `task-<id>`. The stopped loop keeps its work tree, branch, transcript, and pull request, and the command records the status `stopped` with a reason. The default reason is `stopped by owner`; `--reason <text>` records another one.

The claim option is `--keep-claim` by default, because the work tree, branch, and pull request remain. `--release-claim` requests the release of the local claim of that item. A running stop can return `requested`. The two flags cannot be combined. The loop checkpoint records `claimState: "kept"` or `claimState: "released"`, and `batch status` shows it.

An initial stop with `--release-claim` leaves the checkpoint unchanged if a claim remains. A release-only stop can also refuse if the claim changes before removal.

A queued, waiting, or paused loop becomes `stopped` before it launches. A running loop's child receives a cooperative cancel. The cancel is SIGINT on POSIX, or a per-attempt cancel file that the headless runtime observes, with a bounded process-tree end. The supervisor records the stop after the child exits and uses whatever transcript evidence is available.

`--release-claim` on a loop that already ended as `stopped` is a release-only command. It creates no control request, runs under the control gate, never recreates a removed store, and changes only `claimState` to `"released"`. It removes this batch's dead claim only if the file still holds the text the liveness check read, and it finishes an interrupted release that left the claim gone and `claimState: "kept"`. A claim of another batch counts as no claim of this batch: it stays untouched, live or dead, and the checkpoint records `claimState: "released"` if it is not recorded yet. It refuses with exit 2 and writes nothing in these cases:

- A live supervisor holds the batch.
- A control request is malformed. The message names the read problem and the file path.
- This batch's claim has a live owner.
- A claim is unparseable.
- The claim changes after the liveness check and before the removal.

Each refusal leaves the claim, checkpoint, and request file in place. A valid leftover control request of kind `stop` or `set-task` cannot change the stopped loop. The command consumes it after the release, and it never changes the outcome. So a `stop` request with `keepClaim: true` does not stop the release. A `set-task` request does not change the task.

A repeated release with no request exits 0 and writes nothing, also when another batch now owns the claim. With a leftover valid request, it removes only that file and exits 0. `--reason` on this path does not change the stored reason, and the JSON output reports the stored reason. Another ended status, or `stopped` without `--release-claim`, still refuses with exit 2.

`agent-loop batch set-task --batch <id> --item <item id> (--task <text> | --task-file <path>)` replaces the task text of a queued, waiting, paused, or running item. The two text flags are mutually exclusive, and a missing or blank text is refused. The text is literal: no placeholder is rendered.

The replacement is stored in the loop checkpoint and in the frozen item list. A later launch and `batch resume` use it instead of the text frozen at start. A queued or waiting loop keeps its status and uses the new text when it launches. A running loop's child is stopped alone. The loop returns to the queue with the new text, its remaining step budget, and the uncommitted edits of the stopped turn. The other loops keep running.

Only with uncommitted work-tree edits, the next attempt's first worker turn states those edits are from a turn under the replaced task. Only with uncommitted work-tree edits, the next attempt's first worker turn tells the worker to check them against the new task before building on them. The relaunch takes the worker model and reviewer selection from the loop transcript. The checkpoint records `taskSource` with the source kind (`inline` or `file`), the file's base name for a file source, and the source time.

`batch status` shows `taskSource`. `--full` shows `task` and `taskText` too.

- `batch set-task` text stops at 65,536 UTF-8 bytes at intake. The refusal happens before the control request is written.

Both commands write one exclusive control file per item under `controls/` in the batch store, except the stopped-loop release-only path, which writes none. A live supervisor holds an owner lease under `supervisors/` and consumes the file; when no supervisor lease and no live child exist, the command applies the change to the checkpoint directly under the short `controls.lock` gate. A live batch owns every checkpoint and claim transition. A request for a loop whose per-loop ownership lock another live process holds stays pending for that owner. A replaced loop becomes schedulable only after its control file and per-loop lock are gone. A transient sharing failure is retried; a persistent one leaves the recoverable file on disk and the batch reports `paused` instead of `completed`. A fresh resume reaps a dead-owner loop lock through the guarded stale-lock path and removes a terminal item's leftover control file before it reports `completed`; the guarded acquisition and the nonce release both use the bounded EPERM/EBUSY retry, a live owner is never retried or removed, and a live or unremovable lock or a persistent control-file cleanup keeps the batch `paused` with a non-zero exit. For a command that creates a request, a second request for an item whose request is still pending is refused. A refused flag combination, an unknown batch or item, an item that already ended in any other case, and a missing value exit 2 and write nothing. [ADR 0204](https://github.com/andromarces/agent-loops/blob/main/adr/0204-stop-one-batch-loop-or-replace-its-task.md) is the design, and [ADR 0285](https://github.com/andromarces/agent-loops/blob/main/adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md) adds the release-only path for a stopped loop.

## Removing a finished batch store

`agent-loop batch remove --batch <id>` removes one batch store, `<runs root>/batches/<batch id>/`, when the batch is finished. It removes the store only when all of these hold:

- `batch.json` status is `completed` or `failed`.
- Every loop is `succeeded`, `skipped`, `failed`, or `stopped`. A `needs-owner`, `interrupted`, `waiting`, `running`, or `queued` loop keeps the store.
- No loop record names a decision without an answer. A historical decision file left by a stop that cleared the loop no longer keeps it.
- No reclaimable stale claim of this batch remains. A live claim of this batch keeps the store. A dead claim of this batch keeps it when that item's loop checkpoint is `failed`, the checkpoint that authorizes the next batch to reclaim the claim, or `stopped`, where the reason names the full command `agent-loop batch stop --batch <id> --item <item> --release-claim`. A dead claim whose checkpoint is neither `failed` nor `stopped` is not a keep reason, so the removal deletes the eligible store and leaves that claim in place. A claim of another batch is neither a keep reason nor removed.
- No live supervisor lease, control lock, or batch lock holds the batch.
- The recorded batch work-tree root no longer exists.

Any other state keeps the store and exits 1 with the first failing reason. A `running`, `interrupted`, `paused`, or any other status that is neither `completed` nor `failed` keeps it with the status as the reason. A kept store gets no write: no `batch.json` update and no marker file. A refusal because another owner holds a lock writes nothing and leaves that lock in place.

Before it reads the store, the command checks that `batches` and the store root are real directories, not a link or junction, and that the real path of the store sits directly inside the real path of `batches`. It repeats those checks and the store identity under the batch lock before the rename, and checks the tombstone identity after the rename. A linked or replaced store is refused with exit 1 and its target is untouched. The command also refuses a runs root inside any Git work tree, as `batch start` and `batch resume` do. Lock acquisition never creates the store directory.

The command deletes only the batch store directory. It never deletes, releases, or edits a claim file or any other path, of this batch or another batch. A live claim of this batch is a keep reason. The delete follows no link or junction: a link inside the store is unlinked, and its target survives.

A removal first renames the store to the tombstone `<runs root>/batches/.remove-<batch id>`, then deletes the tombstone. A rename that fails keeps the original store intact, prints the summary with the reason, and exits 1; run the command again later. A delete that fails after the rename leaves the tombstone, prints the summary with the failure, and exits 1; a later `batch remove --batch <id>` finishes the deletion and exits 0, even when the store is already gone. A retry also finishes a stranded empty store path beside the tombstone, left by another batch command's default lock call or a concurrent remover from before the `createParent: false` opt-in. The retry removes that path only when it holds nothing, or only stale `batch.lock` or `controls.lock` files, and releases those stale locks. Any other entry, such as a store with real content or a leftover temporary lock file such as `batch.lock.*.tmp`, keeps both the store and the tombstone and names the reason.

An unknown batch id or a missing store exits 2 and removes nothing. An invalid batch id, such as one with a path separator or `..`, is refused with exit 2 before any filesystem access. A removed store exits 0 with `status: "removed"`. [ADR 0205](https://github.com/andromarces/agent-loops/blob/main/adr/0205-remove-a-finished-batch-store.md) is the design, [ADR 0218](https://github.com/andromarces/agent-loops/blob/main/adr/0218-accept-a-failed-batch-status-in-batch-remove.md) partially supersedes its completed-only status rule, and [ADR 0285](https://github.com/andromarces/agent-loops/blob/main/adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md) makes a dead claim of a stopped loop a keep reason until its release command runs.

## Waiting for a blocker merge

An open blocking issue can make a loop `waiting` instead of a final skip. A `waiting` checkpoint records `skipReason: "blocked"` and `blockingIssues`.

A loop that never launched holds no claim, work tree, or slot while it waits. A resumed loop that waits keeps the claim and the work tree that it already has.

`batch stop --release-claim` and the close of the issue can release the claim of a waiting loop ([stop rules](#stopping-one-loop-or-replacing-its-task)). When a running or resumed batch reads that the issue of a waiting loop is closed, it marks the loop `skipped`. It then tries to release the claim. Neither way releases a claim of another batch, and another live process can keep the claim in place. Neither way removes the work tree.

The batch re-checks a waiting issue every 15 seconds on a monotonic clock. A closed issue is reported as `skipped` with reason `closed` and launches nothing. A failed poll read retries on the next poll and logs a warning, unless an interrupt stopped the batch. When every blocker closes, the poll can return the issue to the queue, with no new start command. It does so only while the issue is open and its loop still waits. A fresh launch then needs a free slot, [eligibility](#selection-and-eligibility), and later checks.

A waiting issue keeps the foreground command live until its blockers close or the command is interrupted. A pending decision does not keep it live, because only the owner can answer it.

## Notifications

On macOS and Windows the batch sends a desktop notification for five events. The events are a new pending decision, a required owner merge, a state where only owner merges remain, batch completion, and the second worker timeout in a row in a loop's streak. Linux and other platforms spawn nothing.

The notifier passes the text as an argument on macOS and as environment values on Windows. The text never enters a script. The notifier bounds the text, the process time, and its own child. A failure logs a warning and never fails the batch.

## Claims and checkpoints

The local claim of one repository and item is `<runs root>/batches/claims/<repo key>/<identity>.json`. The repo key is the first 12 hex characters of the SHA-256 of the canonical main work tree path with the Windows drive letter lowercased. An issue identity is its number, a pull request identity is `pr-<n>`, and a task identity is `task-<id>`. It is created atomically with no overwrite, and a partial or unparseable claim counts as held.

Before it starts a child, the launch path acquires the claim or reuses the claim of this batch. A `batch resume` recovery can start a child with no new acquisition. An `interrupted` or `needs-owner` transition leaves any existing claim in place.

The terminal release check covers failed and skipped checkpoints after admission. For a successful loop, that check requires recorded cleanup. `releaseOwnClaim` in `src/batch/store.mjs` decides each release request of that check. That function keeps an unparseable claim, a claim of another batch, a claim of another live process, and a claim that changed after the read. Successful cleanup can separately request exact-text removal of a claim it read.

A stop leaves any existing claim in place by default. `--release-claim` requests its release under the [stop rules](#stopping-one-loop-or-replacing-its-task).

A later batch reclaims a dead claim of another batch when its owner checkpoint is `failed`, as before. It also reclaims one when the recorded batch id passes the batch id validator and an lstat of `<runs root>/batches/<batch id>` fails with ENOENT. The own-batch and failed-checkpoint paths read no manifest.

These keep the claim on the missing-store branch: an existing owner directory, a regular file at that path, a link, or another lstat error. The directory keeps it with or without a manifest or checkpoint. A malformed manifest or checkpoint is not proof of absence. An owner checkpoint that is not `failed` keeps the claim, and [ADR 0285](https://github.com/andromarces/agent-loops/blob/main/adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md)'s release command remains the path for a stopped loop. A live or unparseable claim, and a parsed claim whose recorded issue or repository does not match the claim file, is never reclaimed.

The removal compares the claim text, so a claim that changed after the read stays. A first claim read that finds an existing held claim returns held only after a second read confirms the same text, and it removes nothing. A reap and every other path run the two-attempt create-and-read loop, and a removal error propagates as on main. A stable held retry reads the claim twice and writes nothing, not even a temporary file. With an existing claim that stays held, a write error of the claims directory surfaces only when a create or removal is attempted. [ADR 0297](https://github.com/andromarces/agent-loops/blob/main/adr/0297-reclaim-a-dead-batch-claim-whose-owner-store-is-gone.md) is the design.

The batch store is `<runs root>/batches/<batch id>/`. In it, `batch.json` holds the frozen item list, settings, and batch status; `loops/<segment>.json` holds one checkpoint. `transcripts/<segment>.json` holds the headless transcript; `logs/<segment>.<attempt>.log` holds the child output. The segment is `issue-<n>` for an issue, `pr-<n>` for a pull request, and `task-<id>` for a task. The runs root is `AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`. Set it to a stable path when a checkpoint must survive a reboot.

A task over 8,192 bytes reaches its child through `--task-file` from `tasks/<segment>.txt`.

The store also holds `decisions/<decision id>.json`, `answers/<decision id>.json`, one `controls/<segment>.json` per pending stop or set-task request, one `supervisors/<pid>.<id>.json` lease per live supervisor, and `cancels/<segment>.<attempt>.cancel` for a cooperative child shutdown. Each file is created with no overwrite, and a partial or unreadable file fails closed.

Checkpoints are written on an event only. The events are `start`, a launch, a skip, a child exit, a child worker timeout switch report, a reconciliation change, a decision or wait change, and the final status. There is no heartbeat and no periodic write. `batch status` writes nothing. A resume with no actionable work writes no checkpoint. A stale `running` manifest updates to `waiting`, unless an [interrupt](#interruption-and-resume) comes first.

Unless the [push permission check](#push-permission) ends the command, a resume writes an already-`waiting` manifest in this order. First, some passes write `running` and clear the pause reason, even while a `waiting` loop stays blocked. One is a pass with an actionable loop that is not a setup retry. Such a loop is a `waiting` loop, a `needs-owner` loop with an answer, a non-terminal loop, or a `succeeded` loop with no cleanup record. The other is an idle pass whose `needs-owner` loop lock another process holds.

A pass whose actionable loops are all setup retries writes `running` only when a retry takes its claim and passes work-tree verification. A refused retry of a still-`failed` checkpoint leaves the manifest unchanged. Then the finalization stores the status that it derives. The first rule that applies wins:

1. `interrupted` after an interruption.
2. `paused` with the reason that a launch recorded. That reason is a failed eligibility read, or `pull request <n> returned a 250-commit page`.
3. `paused` with `a loop is owned by another resume`, when this resume skipped a loop for a held resume lock, or a loop is `running`. The resume drops a skip when the lock file is gone and the loop needs no action.
4. `waiting` when a `waiting` or `needs-owner` loop remains.
5. `paused` with `a loop is held, see its reason`, when a held main work tree stop leaves a loop `interrupted`.
6. `failed` when a loop is `failed`.
7. `paused` with `a replacement cleanup is incomplete` when a loop lock, a requeue, a control cleanup, or a `queued` loop remains.
8. `paused` with the residual reason.
9. `completed` otherwise.

A residual reason starts with `the ownership lock of item <item key>`. It ends with `is unreadable`, `is held by a live process`, `cannot be acquired: <error>`, or `cannot be removed: <error>`. It can instead start with `the control file of item <item key>`. It then ends with `is unreadable` or `cannot be removed: <error>`. The `<item key>` is the issue number, `pr-<n>`, or `task-<id>`.

An idle pass with no held lock writes neither `running` nor `waiting` before the finalization.

After an interrupt, a resume that does not [own the batch](#interruption-and-resume) stores none of these statuses.

## Loop statuses and the summary

A loop is `queued`, `running`, `waiting`, `succeeded`, `skipped`, `failed`, `stopped`, `needs-owner`, or `interrupted`. `batch status` reports a `running` loop whose recorded owner is dead as `stale` and names `batch resume` as the next action. It also shows each pending decision's options and recommendation, each required merge, and the completion state. A `needs-owner` loop with reason `pr-head-unresolved` names its pull request and the next action. The pull request is the declared one, or the undeclared one when no declaration exists.

`batch status --batch <id>` prints compact one-line JSON by default. It omits `items`, `task`,
`taskText`, `taskOverride`, `text`, and `settings.taskTemplate`, and keeps `taskSource`. `--full`
prints the full indented JSON, with `items`, task text, and whole path lists, for both status
forms. With no id, `batch status` prints one compact entry per batch, newest first, with `id`,
`status`, `createdAt`, and loop status counts. The no-id form makes no GitHub read. An unreadable
checkpoint keeps its entry and names the error in `error`.

The compact form bounds each path list to its first 20 entries and adds a total sibling. The total
fields are `pathsTotal` for `overlapGroups[].paths` and `trialMergeGroups[].paths`, `conflictsTotal`
for `trialMergeGroups[].trialMerge.merges[].conflicts`, and `overlappingPathsTotal` for
`loops[].baseAdvanced.overlappingPaths`. The fields `needsCombinedValidation`, `trialMergeNotRun`,
and `trialMergeSkippedGroups` come from the full lists. The compact form also cuts
`trialMergeGroups[].trialMerge.notPassed.tail` to its last 2000 characters and adds `tailTotal`.
When more than four groups hold a tail, each one keeps an equal share of 8000 characters. The
printed `batch start` and `batch resume` summaries keep the whole stored tail.

`start` and `resume` print progress on stderr and one JSON object on stdout with the batch id,
status, and one entry per item. Each entry holds its identity in `issue` (an issue number,
`pr-<n>`, or `task-<id>`). A non-issue item also holds its `kind` and `mode`. The entry holds loop
status, reason, work tree, branch, pull request, attempts, steps used, and remaining steps. An
item with a reserved ADR number also holds `adrNumber`.

A loop that used its fallback reviewer holds `fallbackUsed: true` and `fallbackReviewer`. The
printed final summary uses the compact loop entry and omits task text. Its indent, other fields,
and path lists stay unchanged. A replaced task also holds `taskSource`, and a stopped loop holds
`claimState` as `kept` or `released`. The `--full` status holds `task` and `taskText` too.

A loop whose runtime refused to declare the pull request its worker opened also holds `prUndeclared`, the resolved number, or `null`. A declared `pr` always wins. The loop keeps `prUndeclared` until an attempt records another pull request, declared or undeclared. A merged pull request with that number proves success and stays in `prUndeclared`. A merge that proves another pull request of the branch records that one in `pr` and clears `prUndeclared`. A resume stores the undeclared number that the transcript records before it ends or relaunches the loop. It stores a declared pull request in its place when one replaces a stored undeclared number. A loop with no stored number keeps the `pr` that its exit writes. `batch status` names the undeclared pull request beside the finish report.

It also holds log, transcript, cleanup result, and report. A `review-only` report also holds the reviewer `verdict` (`accept`, `reject`, or `unknown`). It keeps the reviewer findings, blockers, notes, and deferred items in `reviewerFindings`, `reviewerBlockers`, `reviewerNotes`, and `reviewerDeferred`. A batch that names only `--issue` keeps the previous entry shape.

A `succeeded` loop whose finish summary holds a `notDone` other than `none` also holds `partial: true` and `partialReasons` with `not-done`. A `succeeded` issue loop also holds them with one delivery reason: `no-pull-request` when it records no pull request number, `pull-request-does-not-close-issue` when its pull request does not name the issue among the issues it closes, and `closing-reference-unread` when that evidence cannot be read. The closing evidence is read through the same helpers as the eligibility check, but counts only the closing references whose repository equals the batch repository, compared by owner and name without case or trimming, plus the body keywords of a pull request whose base is not the default branch and its commit messages. It is read once when an issue loop succeeds, for the declared pull request of the final attempt, else the recorded undeclared one. The recorded undeclared one is read only when the final attempt compared or recorded it, or a reconciliation read it as merged; otherwise it reads as `closing-reference-unread`. A failed call, a reply without a closing reference list, a closing reference with no repository identity, and a commit list that reaches the 250-commit page without naming the issue each log one warning and read as `closing-reference-unread`, so unreadable evidence never reads as delivered. A reference to another repository, or one whose identity is malformed, is not closing evidence for the loop. The eligibility check excludes an issue by a closing reference's number, except a reference whose present identity splits into owner and name and names another repository. A missing identity, an identity that does not split, and the batch repository itself, compared by owner and name without case, keep the exclusion. A failed or missing batch repository identity read also keeps the exclusion and is a failed [batch-wide read](#selection-and-eligibility). A loop without a reason omits both fields. `batch status` reports `completion.complete: false` while a partial loop exists, so a partial delivery never reads as fully delivered. [ADR 0178](https://github.com/andromarces/agent-loops/blob/main/adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md) is the design, and it partially supersedes decision 8 of [ADR 0110](https://github.com/andromarces/agent-loops/blob/main/adr/0110-release-batch-slots-on-owner-decisions.md). [ADR 0179](https://github.com/andromarces/agent-loops/blob/main/adr/0179-admit-an-issue-whose-only-open-closing-reference-names-another-repository.md) partially supersedes decision 6 of ADR 0178.

A batch that reaches `completed` or `failed` holds one `overlapGroups` list in the summary and in `batch status`. Each group holds `pulls` and `paths`. `pulls` lists the pull requests that the loops record and that change at least one common file, whatever the loop status. `paths` lists the paths that at least two of them change.

The pull request of a loop is its `pr`, else its `prUndeclared`, as the merged proof and `batch status` take it. A succeeded loop's pull request is compared without a state read. A pull request that only a loop with another status records is read through the REST pulls endpoint first: a closed or merged pull request stays out of the comparison, an open one reads its file list, and a state read that fails is named in `overlapIncomplete` with one warning. A number that both a succeeded loop and another loop record is read once, as the succeeded loop's pull request. A chain of shared paths joins one group. A batch with no common file holds an empty list. Without `--trial-merge` and `--trial-merge-all`, the batch only reports the groups and merges, combines, and tests nothing.

The changed files of one pull request come from the paginated REST file list, read from the repository host of the batch, with every `Link` target judged against that same host. The list is checked against the changed-file count of that pull request, and the pull request head and base are read before and after it. A list that the read cannot prove complete, because a read fails, the head or the base changes, the list length differs from the count, the list reaches the 3000-file API cap, it repeats a path, or an entry names no path, is reported in `overlapIncomplete`. That field holds the pull request numbers whose file list was unread or unprovable, and it is empty when every list is complete. A warning names each such pull request, and a failed repository-name read logs one warning for each pull request it marks incomplete. A succeeded loop that names neither a declared nor an undeclared pull request number is left out of the comparison and named in one warning, so a missing number never reads as no overlap. A loop with another status that names no number is left out without a warning. A pull request state that the read cannot establish is reported in `overlapIncomplete` too, with one warning. A failed read never fails the batch. The overlaps are read before the batch is recorded `completed` or `failed`. A cancel during the read exits `130`, and the batch records `interrupted` only when no terminal status is stored: a `completed` or `failed` status that another process already stored stays, while the canceled command still exits `130`. After the cancel, a resume that does not [own the batch](#interruption-and-resume) records no status. Under the batch lock, a finalizer saves the report only when none is stored, never replaces a stored report, a failed or slower read included, and never moves a batch that another process recorded `completed` or `failed`. The next `batch resume` computes the report when none is stored. A resume of a batch that already ended keeps the stored lists, except a setup retry whose success delivered a pull request clears them before it records the loop success. The next completion then runs the normal first-completion read and saves a fresh report and trial. A finalizer that read the manifest before the clear refuses its older report and status. [ADR 0176](https://github.com/andromarces/agent-loops/blob/main/adr/0176-report-batch-pull-requests-that-change-the-same-files.md), [ADR 0177](https://github.com/andromarces/agent-loops/blob/main/adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md), and [ADR 0248](https://github.com/andromarces/agent-loops/blob/main/adr/0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md) are the design.

`batch status` also reads the base advance of each loop that holds an open pull request. The pull request state, base-head, and compare reads are REST reads pinned to the batch repository host: the pull request state, base branch, and head, the base branch head, and the merge base of the head with the base branch head through the compare endpoint. The reused pull request file-list proof keeps the overlap report's `gh` repository resolution ([ADR 0176](https://github.com/andromarces/agent-loops/blob/main/adr/0176-report-batch-pull-requests-that-change-the-same-files.md), [ADR 0177](https://github.com/andromarces/agent-loops/blob/main/adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)). A loop whose base did not advance holds no `baseAdvanced` field. An advanced base holds `baseAdvanced` with `from`, the merge base, `to`, the base branch head, and `overlappingPaths`. A non-empty overlap also holds `needsCombinedValidation: true` on that loop. The base advance list and the pull request list must each be proved complete. A failed read, a list at the 300-file compare cap, a repeated path, an entry with no path, a moved head or base, a reply without the merge base, and a file-list reply whose range or merge base differs from the first read all report `baseAdvanceError` for that loop, and the other loops and fields still print. A failed repository lookup is retried for the next loop. A loop with no pull request number, or whose pull request is not open, makes no base read. The read stores nothing, and `batch status` still writes nothing. [ADR 0195](https://github.com/andromarces/agent-loops/blob/main/adr/0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md) is the design.

With `--trial-merge` on at start, the batch trial-merges each overlap group whose pull requests belong to at least two succeeded loops before it records `completed` or `failed`. A group with fewer than two succeeded loop pull requests runs no trial. With `--trial-merge-all`, it instead trial-merges every succeeded loop pull request head as one group, in loop order, whether or not paths overlap. That group replaces the overlap groups, and `overlapGroups` is still computed and reported. The retry marker names the loop that was retried from setup-failed, so only that loop's outcome triggers the reset write. The retry launch marks the batch `running` and clears the pause reason, as a resume does before it launches any other loop; it does not advance the epoch, reset the notification flag, or clear the report or trial. An epoch-bumping write runs before a retried loop's success or needs-owner outcome is recorded: it advances `completionEpoch`, resets `completionNotified`, and resets a terminal status written by an older finalizer to running. On a success that delivers a pull request it also clears the stored overlap report and trial result and marks the completion state cleared; on a success without a pull request it keeps them, and the completion runs no trial for the stored group. When the retry reaches a terminal status, the new epoch sends one completion notification; a needs-owner retry sends the owner-decision notification instead. A retry batch decides whether to compute the report and trial from the manifest as it stands under the store lock when the completion decides; a stored trial that the retry did not clear is reused by that completion. Two concurrent resumes can both pass that decision before either stores the trial and both run it, as concurrent finalizers do, so there is no trial lock. A crash before a delivered-pull-request success leaves only a set marker, so the next resume records the success and recomputes; a no-PR success does not set a clear marker and keeps the stored report and trial. A retry that ends failed keeps the failed state. No other write advances the epoch, resets the notification flag, or clears the report or trial. A finalizer cannot overwrite a terminal status saved in the same epoch. A finalizer that read the manifest before the bump refuses every write, including the completion-notified mark, so it cannot exclude the retried pull request, block the newer finalizer, or suppress its notification. A finalizer that refuses or observes a stale epoch stops its notification and work-tree root removal and reports the persisted manifest and current loop records instead; a retry batch reads the epoch again right before the removal, while a batch with no retry uses the final status write's value and adds no read. The next completion runs the normal first-completion path: it reads the current pull requests, computes the overlap report and the trial for the whole current set, and saves both because none is stored. The head reads, cancel handling, timeout handling, and concurrent-finalizer guard of a completion stay in force. A retry that fails keeps the stored state. A retry that succeeds without a pull request keeps the stored report and trial but advances the epoch and resets the notification flag, so a terminal completion sends one notification and runs no trial for the stored group; a needs-owner retry sends the owner-decision notification instead. A cancel during the recomputed completion leaves the cleared state for the next resume.

Passing both flags means `--trial-merge-all`. The manifest stores `trialMergeGroups`, one entry per group. Each entry holds `pulls`, `paths`, and `trialMerge`; an all-pull-request entry also holds `allPulls: true` and an empty `paths`. `trialMerge` holds `merges` and `tests`. Each merge holds `pr`, `head`, and `conflicts`, plus `error` only on a failure. `tests` is `passed`, `failed`, `not-run`, or `skipped`.

The step adds a detached work tree on the base and merges the heads in loop order. A conflict records its paths and runs `git merge --abort`, and the next head merges. After a merge or a merge abort that timed out, each later head of the group records an error and is not merged. A clean group runs `--setup-cmd` and then `--test-cmd`.

`tests` reports the test command only. A test command that started gives `passed` or `failed`, and one that did not start gives `not-run`, for example at a slot timeout. A setup command that does not pass also gives `not-run`.

Either command that does not pass adds `notPassed` to `trialMerge`, with `command` (`setup` or `test`), `status`, `exitCode`, and `tail`. `status` is `fail`, `timed-out`, `slot-timeout`, or `error`, and `exitCode` is `null` when none exists. `tail` holds at most the last 8192 characters of the redacted output, and it is empty with no output to report. [ADR 0422](https://github.com/andromarces/agent-loops/blob/main/adr/0422-report-the-trial-merge-command-that-did-not-pass.md) is the design.

When a trial merge is on and no result is recorded, the summary and `batch status` derive `trialMergeNotRun` with the reason from the stored setting, `trialMergeGroups`, `overlapGroups`, and the succeeded loops that hold a pull request. A stored batch written before the field existed shows the same reason. The reason is `no overlap group` for `--trial-merge` when no overlap group exists, `no overlap group holds two succeeded loop pull requests` when overlap groups exist and none holds two, or `fewer than two succeeded loops hold a pull request` for `--trial-merge-all`. When some overlap groups run and others do not, `trialMergeSkippedGroups` lists each left-out group as `{ pulls, reason }` with the reason `fewer than two succeeded loop pull requests`. It is derived from the stored fields, adds no manifest write, and is absent when empty. A canceled batch says `the batch was canceled before a trial merge result was recorded`, which covers a cancel before launch, during the merge, during setup, or during the test run; ADR 0191 drops its trial reports. The field means that no result is recorded, not that no trial merge started. A batch whose every item is skipped at preflight stores no state, so its summary names the reason and `batch status` has no record.

An interrupted `batch resume` that does not own the batch and lands no status write omits `trialMergeNotRun` from its summary. Another supervisor can record a trial merge result after the manifest read.

The step pushes nothing and tries to remove its work tree on every exit path. A cleanup that cannot be confirmed adds `cleanupError` to the entry. A failed, timed-out, or empty work tree list names that read. A work tree folder or registration that remains names its path, says either that Git still lists the work tree or that the path is a leftover directory that Git no longer lists, and ends with the error of a failed `git worktree remove`. When that command fails and a following list read also fails, `cleanupError` says that the registration state is not known, with the list error and the Git error. A failed removal that leaves no folder and no registration adds no `cleanupError`. Secret environment values in `cleanupError` are redacted. A killed or force-stopped process can skip or interrupt the cleanup, so it can leave the trial work tree folder, its Git registration, or both. When `git worktree list --porcelain` shows the trial work tree as locked, run `git worktree unlock <path>` first. Then remove any leftover folder and run `git worktree prune`. After unlock and prune, delete a metadata folder under `<common git dir>/worktrees/` (`git rev-parse --git-common-dir`) only when `git worktree list` omits it, it has no `gitdir` file, its name is the trial work tree folder name with an optional numeric suffix, and no other batch run or `git worktree add` is running in that repository. Otherwise leave it in place. A cancel during the trial exits `130` and stores neither report. With no `--test-cmd`, no setup runs and tests are `skipped`. [ADR 0191](https://github.com/andromarces/agent-loops/blob/main/adr/0191-trial-merge-and-test-each-batch-overlap-group.md) is the design, [ADR 0198](https://github.com/andromarces/agent-loops/blob/main/adr/0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md) extends it for the all-pull-request group, and [ADR 0248](https://github.com/andromarces/agent-loops/blob/main/adr/0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md) adds the succeeded-head rule and the skipped-group reason.

The report holds the last attempt's finish summary, error, failed-turn test result, and delete-by-hand warnings. It also holds a `state`: `read`, `no-attempt`, `unread`, or `missing`. A `state: "read"` report with a null `summary` also holds `lastTurnItems`: the last child turn's role, `deferred`, `notes`, and `blockers`. An `unread`, `missing`, or `no-attempt` report omits the field. A last turn without a parsed report reads null items and a `reason`. A loop that fails its `--setup-cmd` before its first attempt holds `state: "no-attempt"` and an `error` that names the cause: the exit code, or the timeout or the cancel, then the redacted stderr tail, bounded to 8 KiB of UTF-8 bytes and cut on a character boundary. The batch progress line names the short cause, for example `failed (setup-failed: exit 127)`. [ADR 0201](https://github.com/andromarces/agent-loops/blob/main/adr/0201-record-the-cause-of-a-failed-batch-setup-command.md) is the design.

The report describes only the attempt that ended. A checkpoint update that starts an attempt, requeues the loop, or advances the attempt count stores no report, so a running attempt and a requeued loop carry no report of an earlier attempt. The attempt count and the cleared report are written together. A canceled relaunch restores the prior status, count, and report when no control settled the checkpoint. A control applied in that poll settles the loop and leaves no report of the earlier attempt. A write that ends no running attempt builds no report, and a needs-owner write from a checkpoint that is not running keeps its stored report.

A needs-owner state carries its own attempt's report forward to an `abandon` or `skip`, which never replaces a readable report with an `unread` one. A checkpoint `report: null` means the state holds no report; the summary and `batch status` render it as the `missing` report object, not as `no-attempt`. An offline stop of a running attempt with a recorded child reads the transcript once and stores that attempt's report, read or unread; when the read fails it keeps a stored readable report and logs the failure. A supervisor stop that settles a recorded child stores that attempt's report, read or unread. The launching supervisor's stop of a live child reads the transcript once for step and pull-request accounting and the report. A replacement supervisor that settles a dead recorded child reads it once and stores the report.

A stop of a loop with no recorded child for the current attempt — the final pre-spawn poll, a queued or requeued loop, or an offline running checkpoint whose pid is null — reads no transcript and stores no report. [ADR 0251](https://github.com/andromarces/agent-loops/blob/main/adr/0251-keep-the-stored-batch-loop-report-attached-to-the-attempt-that-produced-it.md) is the design. [ADR 0253](https://github.com/andromarces/agent-loops/blob/main/adr/0253-close-three-batch-loop-checkpoint-gaps.md) records the later checkpoint rules.

The transcript warning list and the report keep 20 warnings, and `warningsOverflow` names the rest. A capped array in the report keeps its first 20 entries, and a `<field>Overflow` count beside it names the rest. A `transcriptRead` value with `ok: false` means the transcript was unread. Every summary, error, test, and warning field is then null.

Exit codes:

- `0`: every selected issue ended `succeeded`, `skipped`, or was stopped by its owner.
- `1`: a loop ended `failed` or `needs-owner`, the batch waits on a decision or merge, or the queue paused.
- `2`: a refused setting, or a refusal before any state write.
- `130`: SIGINT ended the batch. On Windows, Ctrl+Break also gives this code. A console close gives it unless Windows ends the runtime first.

## Interruption and resume

A resume that finds the batch store removed recreates no batch store, checkpoint, claim, or lease, and exits with the unknown-batch usage error (exit 2). An interrupted resume that does not own the batch exits 130 instead. Every store write on that path takes a lock that does not create a missing parent and maps the missing-store error to that usage error.

Unless the [push permission check](#push-permission) or an interrupt ends the command, a resume takes the supervisor lease for actionable work or a held loop lock. The already-ended finalization takes none. A removal that runs after the lease sees it and keeps the store. Concurrent lease-less finalizations can still recreate the default work-tree root during a trial merge; that window applies to `completed` batches.

The first SIGINT stops new launches, forwards SIGINT to each live child, and waits up to 30 seconds for each to exit. Each child writes its transcript and exit code. The batch then writes the changed checkpoints, marks the loop of each signaled child `interrupted`, or `needs-owner` for an unreadable pull request declaration (a loop that never launched can stay `queued` or `waiting`), keeps every work tree and claim (a canceled setup retry can release its claim), and exits 130. A second SIGINT ends the child trees without waiting. A hard kill runs no handler. The next `batch resume` checks process ownership before it continues a loop.

A resume owns the batch from the first of two events. One event is a landed write of this command that marks the batch or a setup retry as running. The other event is this command starting a child or taking over a live child. A stored `running` value, a held lease, and a held loop lock give no ownership.

An interrupt counts as before a status write when it is recorded before the rename call that lands the write starts. Otherwise it counts as after it, because a started rename cannot be recalled. After an interrupt is recorded, an unowned resume lands no batch status write, and it starts no new loop lock, supervisor lease, or child launch. Reads, the step in flight, the temporary file of a refused write, releases, and other cleanup steps do not count. Such a resume exits 130, also when the control lock is held. A status that it already stored stays, and the summary reports that status.

Such a resume tries to release every lock and lease that it took. A failed release neither skips another release nor replaces exit 130. A failed batch lock release after a landed `running` rename still surfaces that error and leaves `running`. [ADR 0417](https://github.com/andromarces/agent-loops/blob/main/adr/0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md) records the design.

On Windows, once a batch runs, `batch start` and `batch resume` count Ctrl+Break as a SIGINT. A console close requests the cancel of each registered child. Without waiting for the cancel to finish, it then makes one kill attempt per registered child tree. `batch resume` continues the batch within the known limits of [ADR 0366](https://github.com/andromarces/agent-loops/blob/main/adr/0366-handle-ctrl-break-and-console-close-in-batch-commands.md).

A run that throws while a child is live stops that child the same way, writes the same checkpoints, and rethrows the error.

`batch resume` runs each non-terminal loop in order:

1. A checkpoint whose process still lives is not restarted. The resume waits for that process and reconciles it from its transcript. An identity that cannot be read stops the loop as `needs-owner`.
2. The steps used are the sum of the transcript's segments split at each `continued` event. That sum is the highest `result` count of each segment, plus one for a trailing dispatched turn with no result. The checkpoint count is a cross-check, and the larger value wins. A transcript that cannot prove a count stops as `needs-owner` with reason `unverified-steps`.
3. `remaining = --max-steps at start - steps used`. Zero marks the loop `failed` with reason `step-budget-exhausted`; a positive remainder becomes the next attempt's `--max-steps`.
4. GitHub is reconciled before any repeat (below).
5. An attempt that passes the [continuation checks](#launch-and-continuation-checks) continues the same transcript with `--continue-from <transcript> --transcript <same path> --max-steps <remaining>`. A `review-only` child gets no pull request flag. A work mode child gets a matching open pull request as both `--pr <n>` and `--require-ci <n>`. When the gate read returns `rulesets-unreadable`, it gets `--compare-head <n>` instead (ADR 0186). A loop that records only an undeclared pull request gets `--compare-head <n>` too, with no gate read ([ADR 0328](https://github.com/andromarces/agent-loops/blob/main/adr/0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md)). The compare resolves no other pull request, so it still checks that one when the worker opens another.

A pending decision with no answer stays pending and keeps its slot free once no recorded child process is live. A malformed decision or answer keeps the loop `needs-owner` and logs a warning. An answer of `resume` returns the loop to the queue, and an answer of `abandon` ends it as `failed`. An answer of `skip` ends it as `skipped`. `runOne` in `src/batch/supervisor.mjs` takes an applied `resume` answer under the loop lock, through launch for `batch start` and recovery for `batch resume`. Only the launch path can read eligibility, and both paths can stop before a child runs.

The eligibility check ignores the loop's own open pull request that closes its issue. Another branch's pull request still skips the loop. The loop's own recorded pull request, declared or undeclared, is never another branch's pull request. A live answer and a `batch resume` answer share one continuation step. The step applies the `step-budget-exhausted` check before it reconciles and launches.

A loop with reason `setup-failed` and `attempts: 0` is the one failed loop that a resume retries. A queued retry that an interruption left is retried too. A retry must reacquire the claim under the normal acquisition rules. A stale claim that the dead process left can be acquired again. A live foreign claim stops the retry before any setup runs.

The retry accepts the loop's kept work tree, including a pull request item's kept checkout. A checkout of that branch in another work tree is still refused. For the retry, an absent remote branch is accepted only when a successful remote read confirms that the ref does not exist. A failed fetch or remote read therefore keeps the normal error handling. A loop with at least one attempt can also resume on a confirmed absent branch. [GitHub reconciliation](#github-reconciliation) states the conditions.

An eligibility refusal, a live foreign claim, a closed issue, a blocked issue, or a work-tree refusal blocks the retry. The resume then leaves the setup-failed loop untouched, with no manifest or checkpoint write. The loop keeps its stored result. A queued retry left by an exited re-setup follows the handling of any queued loop, including a skip when its issue is closed.

If a second setup failure records `failed` with reason `setup-failed`, the launch end requests [claim release](#claims-and-checkpoints). A canceled re-setup can leave the loop retry-eligible. A queued retry requests release only with readable state, no pending request, and an unchanged task.

A retry that succeeds and delivers a pull request clears the stored overlap report and trial result. The next completion then recomputes both from the current pull requests. A retry that succeeds without a pull request keeps the stored overlap and trial, advances the epoch, and resets the notification flag. A terminal completion then sends one notification and runs no trial for the stored group. A needs-owner retry sends the owner-decision notification instead. A retry that fails keeps the stored state.

A `waiting` issue is re-checked on the same 15-second poll, which can queue it after its blockers close. Both states survive an interrupted session, so `batch resume` keeps them.

### A hard kill during a worker turn

`batch resume` continues a loop that a hard kill stopped during a worker turn only when the proofs below hold and the [continuation checks](#launch-and-continuation-checks) pass. It keeps staged, unstaged, and untracked edits, local commits, and an unfinished merge. Reconciliation changes no local branch, index, or work tree file. It still fetches into the remote-tracking ref.

The resume needs all of these proofs:

- The transcript is outside the work tree. Only such a transcript records the worker turn before the CLI starts.
- The attempt recorded no exit code.
- The recorded process is gone. A reused pid with another start time counts as gone.
- The transcript names the recorded work tree and holds one segment for each attempt.
- The last segment ends inside a worker turn.
- The transcript `error`, each recorded head, and each worker action have a form that the runtime writes.
- The work tree has its recorded identity and branch.
- The head equals or descends from the recorded base commit and the last recorded head. A pull request item uses its recorded pull request head as the base.

With the proof, the local head can be ahead of the open pull request head and the remote head. Both must be ancestors of the local head. A pull request item in a work mode also accepts a moved head between its recorded head and the local head. When the loop records a pull request, another open number removes the proof for the whole reconciliation.

A proven resume needs a successful status read with `--untracked-files=all`. A failed or timed-out read is `needs-owner`. The resumed worker gets one `--worker-note` about the interrupted turn. The claim must still name this batch before the launch and before the spawn.

A hard kill can leave the agent CLI alive. Before the attempt starts, the resume checks the Claude session ids of the transcript against the process table. A transcript with no such id reads no table. A live holder, or a check that cannot run, is `needs-owner`. The loop keeps its attempts and any existing claim. A later `resume` runs the [continuation checks](#launch-and-continuation-checks) again.

Without the proof, a resume of a killed attempt with a dirty work tree becomes `needs-owner`, and a `succeeded` result stays. This includes a kill during a reviewer or orchestrator turn. A `review-only` item and a foreign item get no proof, and a clean one keeps its result. A second kill before the resumed attempt starts a worker turn also stops as `needs-owner`.

The proof cannot separate an edit that another process made after the kill. An agent process that outlives the headless parent can still write the work tree. [ADR 0370](https://github.com/andromarces/agent-loops/blob/main/adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) records the design and its limits.

## GitHub reconciliation

Before a resumed attempt, and before any launch that follows an uncertain exit, the batch reads the work tree head and status. It also reads the fetched remote branch, the pull requests for the branch, the issue state, and the commit count. The work tree record holds the base commit that the work tree was created from. It then applies these rules:

- A [proven interrupted worker turn](#a-hard-kill-during-a-worker-turn) relaxes the clean-tree rules and the equal-head rules below.
- A missing or replaced work tree, or another branch checked out, is `needs-owner`.
- A merged pull request of this branch that holds every local commit, on a closed issue, is `succeeded` and eligible for cleanup.
- A merged pull request that lacks a local commit is `needs-owner` with `unpushed-local-work`.
- A closed issue with no merged pull request, or a closed-unmerged pull request, is `needs-owner`.
- One open pull request whose head equals the local and remote heads on a clean tree resumes. A work mode child then gets `--pr` and `--require-ci`. A `rulesets-unreadable` result of that gate read selects `--compare-head <n>` instead (ADR 0186).
- A loop whose only recorded pull request is undeclared resumes through the head compare: `--compare-head <n>`, with no `--pr` and no `--require-ci`. The finish refuses a closed, merged, or unreadable pull request and a head other than the reviewed one.
- A branch that a successful `ls-remote` confirms absent resumes when all of these are true:
  - The loop has at least one attempt and no recorded pull request.
  - A branch read succeeds and finds no pull request.
  - The fetch did not time out.
  - The work tree is clean, read with `--untracked-files=all`.
  - The head equals or descends from the recorded base commit.
- On that absent branch, a dirty tree resumes only for three loops. They are a `batch set-task` stop during a running attempt, an accounted worker model refusal with kept edits, and a proven interrupted turn.
- On that absent branch, a nonzero fetch exit is accepted when `ls-remote` confirms the absence, also for a missing ref. The confirmation is the exit code and empty output, and no Git text is read.
- On that absent branch, these results are `needs-owner`:
  - A found pull request in any state.
  - A timed-out fetch or `ls-remote`.
  - Another `ls-remote` exit or non-empty output.
  - Another head.
  - A dirty or untracked work tree of a loop that is not one of those three.
- The `needs-owner` reason of an absent branch names the failed condition. It names the uncommitted changes, the unreadable ancestry, the head against the recorded commit, the found pull request number, or the failed remote read. Every refusal keeps the `needs-owner` status, and its reason and decision id follow the named condition.
- The recorded pull request, declared or undeclared, must appear in the branch read. Its own pull request never reads as another branch's pull request.
- Another open head, more than one open pull request, a remote head that differs, or a diverged branch is `needs-owner`.

The batch never force-pushes, resets, merges, reopens, or deletes a branch to make a state fit.

## Failure isolation and cleanup

A loop that ends on headless exit 1 or 2 is `failed` with its reason. A task replaced after a proven abort continues instead (ADR 0381). A pending live `set-task` keeps its ordinary relaunch path for exits without a proven abort. A failed setup (`setup-failed`), a refused finish, or a child error is also `failed`. A failed setup records its exit code, or its timeout or cancel.

It records the redacted, bounded stderr tail as `report.error`. A failure stops neither another loop nor the queue. It can request the [claim release](#claims-and-checkpoints) and keeps the work tree, branch, transcript, and log. A recorded exit 1 with no abort action keeps its failure on resume and normal child finish. So does a recorded exit 2. A main work tree stop is an exception to both.

A `batch resume` retries a `setup-failed` loop that has no attempt. It acquires the claim again through the normal path. It accepts the kept work tree and a remote branch absence that a successful remote read confirms. It reruns the setup command there, and the loop can then launch. [Interruption and resume](#interruption-and-resume) states the refusals of a still-`failed` checkpoint and the handling of a queued retry.

[GitHub reconciliation](#github-reconciliation) states when a loop with an attempt and no pull request resumes on a confirmed absent branch. It also states which loops can keep uncommitted edits.

Every other failed loop is not retried, with these exceptions. A proven provider-safety abort can give a loop one [continuation](#launch-and-continuation-checks) with the fallback reviewer of the batch. An accounted final abort on a worker turn with `refusedModel`, `transient: "no-route"`, or `quotaResetAt` can select `--fallback-worker-model` (above). A replaced task can get a continuation after a proven former abort of each cause (ADR 0381).

A loop that exits 4 is `needs-owner` with reason `pr-head-unresolved`. It keeps its work tree and any existing claim. Its decision offers `resume` and `abandon`. With `resume`, a merged pull request ends the loop `succeeded` only when reconciliation proves the local work covered and any issue closure check passes. With a proven step count and no remaining step, that [continuation](#launch-and-continuation-checks) fails with `step-budget-exhausted` before reconciliation.

A loop stops as `needs-owner` with reason `main-work-tree-changed` after a main work tree change. The evidence is a non-empty `mainWorkTreeChanged` field in the worker envelope of its last worker turn. Only that runtime field selects the stop, never the abort reason text. The final attempt ended aborted, either by the orchestrator or by the headless runtime (ADR 0405). The runtime marks the recorded worker result with `mainWorkTreeStop`.

A runtime stop is pending until the next attempt starts. One gate checks a pending stop before a route settles, reconciles, or starts an attempt. So a pending stop comes before `step-budget-exhausted` and before a merged pull request ends the loop. A child that the first SIGINT signaled can then read `needs-owner`. A canceled or fatal worker turn records no stop.

A failed transcript read hides a runtime stop, so the route keeps the result of a loop with no stop. A finished child then reads `failed` or `interrupted`, and a resume or a pending `set-task` reads `unverified-steps`.

A later attempt that wrote no run segment after the stop takes `unverified-steps`.

The stop is offered only for a clean and pushed loop work tree. The batch reads `git status --porcelain --untracked-files=all` and the remote branch head that `ls-remote` reports. A dirty or untracked work tree, an unpushed or absent branch, and an unreadable read refuse the stop. The stop gate checks clean and pushed state once for an answered stop. Reconciliation still checks the work tree and can refuse the launch.

A child that exits 1, and that the same supervisor settles, keeps `failed` with reason `aborted` after a refusal. On every other route, a refused pending stop stays `interrupted`, and the batch reads `paused`. That `paused` status ranks after `waiting` and before `failed`. The loop keeps its work tree and any existing claim, and no attempt starts. The output names the reason and the changed paths. Fix the work tree, push the branch, then run `batch resume`. A later check can still stop the loop before the decision.

The stop records the report of the finished attempt and the pull request that the transcript declares. It does this the same way as the `pr-head-unresolved` stop. A declaration clears the stored undeclared pull request. A transcript that records no other pull request keeps it. A later `abandon` leaves that report in the failed checkpoint.

A `batch resume` that meets the recorded stop reads the gate again after the evidence and attempt accounting pass. The answer check only decides whether an answered stop can continue. An answer to another decision records a fresh `main-work-tree-changed` decision after the same reads. It records none when the checkpoint keeps an accepted answer for the same task. The checkpoint keeps that answer from the pre-launch checkpoint write until the next child starts. A held-session stop or a claim stop in that time does not ask the question again.

A `resume` answer selects the same continuation step as the fallback relaunch, on the same transcript, work tree, and branch. A later check of [its route](#launch-and-continuation-checks) can still stop it. The loop keeps its remaining steps. After a runtime stop, the first orchestrator turn receives the result of the stopped worker turn. A resumed turn that fails before an orchestrator action leaves the loop `interrupted`. The next `batch resume` gives the result again.

A merged pull request or a spent step budget can still end an answered loop without that turn. After a worker `refusedModel`, the continuation can use the fallback worker model (ADR 0282). With no usable fallback, the loop can fail with the reason that names the refused model. An `abandon` answer ends the loop `failed` with reason `aborted`, and keeps its work tree, branch, and pull request.

Cleanup removes a work tree only for a `succeeded` loop, and only after every check passes. The path is the recorded path under the batch root and not the main work tree, and `git worktree list` names it. The recorded branch is checked out, the device and inode still match, and the tree is clean. Every local commit is pushed, merged, or on the base branch. When the base branch read fails, an open pull request whose full head commit equals the local head also proves the push. A readable base keeps the earlier reasons, so an open pull request is no proof there. The pull request proof reads the declared pull request, or the undeclared one when no declaration exists. When the base branch read fails, cleanup still reads a pull request if `gh` is available. With no proof it keeps the tree and names the failed remote read, never the work as unpushed. A URL in the Git error becomes `<remote>` before redaction. No other live process holds the claim, and no live run lock names the tree.

A failed, interrupted, `needs-owner`, or live loop keeps its tree, and so does a success whose proof fails. A removal that fails can leave a registered work tree, a directory, or both. When cleanup succeeds, the work tree is removed. If cleanup read a claim, it requests removal by exact text. The branch, pull request, transcript, log, and checkpoint stay.

A failure at or after the start of `git worktree add` is reported as `work-tree-failed`, and the report states what can remain before the error:

| Caller             | The report names                                                                  |
| ------------------ | --------------------------------------------------------------------------------- |
| Issue or task loop | The work tree path and the branch                                                 |
| Pull request item  | The work tree path and the head branch, also when the local branch already exists |
| Audit              | The work tree path. The work tree is detached, so it has no branch.               |

A loop report starts `work-tree-failed: the work tree <path> and the branch <branch> can remain:`. An audit pauses with `work-tree-failed`, and its reason holds `the work tree <path> can remain:`. The runtime does not check or remove what it names. The owner checks `git worktree list` and the branch, and removes a leftover before a retry of the same path or branch. A failure before `git worktree add` starts reports no leftover. An audit that SIGINT interrupts during a failed `git worktree add` reports `interrupted by SIGINT: the work tree <path> can remain`.

After every failed `git worktree remove`, also when the directory is gone, cleanup reads the registration again. A reason states one of three results first and keeps the Git error last, with secret environment values redacted:

- Git still lists the work tree. Cleanup deletes nothing. The reason also says when the directory is gone.
- The registration state is not known, with the read error. Cleanup deletes nothing. A failed or empty list, and a failed read of the directory, give this state.
- Git no longer lists the work tree. A missing directory counts as removed. For a present directory, cleanup attempts one link-safe removal, which refuses a changed directory and a real file. A directory that remains is named with its path as a leftover directory.

A directory that stays after a successful `git worktree remove` gets the same link-safe removal. If it remains, the reason is `leftover directory <path>: Git no longer lists the work tree:` and the cause, with secret environment values redacted.

The batch runs no later removal of a leftover directory. The owner removes it by hand after the process that holds it ends. Cleanup runs no `git worktree prune`. For a listed work tree whose directory is gone, the owner runs `git worktree prune`, after `git worktree unlock <path>` when it is locked.

When a batch moves into `completed` or `failed`, it removes the root only when the root is empty and the recorded path is the derived default. A remaining entry, such as a kept loop work tree, keeps the root, and a root passed with `--work-tree-root` otherwise stays. The recorded path and the derived default are compared as text without resolving a link, so a link at the default path is never removed or followed, and only a resume that moves a non-terminal batch into an end state runs the removal.

The batch never removes the main work tree or any path outside its own root. General system temporary directory cleanup stays out of scope. A hard-killed session leaves a checkpoint that the next session resumes. A transcript that never recorded a step count cannot prove the remainder, so that loop stops as `needs-owner`.

## Reviewer audits

`agent-loop batch audit start` coordinates two or more read-only reviewers on one project revision and turns their findings into issues without duplicates. It runs in the foreground and returns one JSON summary. [ADR 0109](https://github.com/andromarces/agent-loops/blob/main/adr/0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md) is the design, and [ADR 0120](https://github.com/andromarces/agent-loops/blob/main/adr/0120-take-an-operator-focus-and-keep-every-actionable-finding.md) defines the operator focus and the keep-every-actionable-finding rule.

```bash
agent-loop batch audit start --repo <main work tree> \
  --reviewer claude --reviewer agy --worker codex
agent-loop batch audit status --audit <id>
agent-loop batch audit resume --audit <id>
agent-loop batch audit approve --audit <id>
agent-loop batch audit remove --audit <id>
```

`start` requires `--repo` (the main work tree, never a linked one), at least two `--reviewer` entries, and `--worker`. A `--reviewer-model` or `--reviewer-effort` after a `--reviewer` sets that reviewer's value; `--worker-model` and `--worker-effort` set the consolidation worker's values. It accepts `--base`, `--work-tree-root`, `--setup-cmd`, `--setup-timeout`, `--timeout`, `--reviewer-sandbox`, and `--focus <text>` or `--focus-file <path>`. The two focus flags are mutually exclusive, and an empty or blank focus is refused. `--base` has the default and the refusals that the batch `start` has.

- The trimmed focus stops at 65,536 UTF-8 bytes at intake. The refusal names the field, size, and limit.

A supplied focus is the only goal of each reviewer turn. Without a focus, each reviewer reports any item someone can act on, defects included. The sandbox flag is accepted only when every reviewer is `codex`. Every refusal exits 2 before a store, work tree, or child exists.

The focus is stored in the audit record. `batch audit resume` and `batch audit approve` reuse the stored focus and accept no focus flag. Either flag is a refused setting that exits 2 and writes nothing. `batch audit status` shows the stored focus.

The command resolves `origin/<base>` once to a commit SHA and creates one detached work tree at that SHA. Every reviewer reads the same work tree and revision, in its own session and in the requested order. A reviewer never sees another reviewer's findings.

The reviewer turn uses the audit reviewer prompt with its read-only, scratch, sandbox, and safety rules. It carries no closing-block rule and no PR-review rule. A Codex reviewer runs with no sandbox unless `--reviewer-sandbox` names one. A `--setup-cmd` runs once in the work tree before the first reviewer and must leave the checkout clean. A tracked or unignored change stops the run as `needs-owner` and starts no reviewer.

After each reviewer turn the runtime reads the work tree HEAD and `git status --porcelain`. The post-reviewer read takes no optional Git lock, so it never rewrites the index. The reads before a reviewer keep the index refresh, so a same-size content change at a cached file stat is still detected.

A changed HEAD or a non-empty status fails that audit and stops the run as `needs-owner` with reason `work-tree-changed`. The reason names the changed HEAD, or the count of changed paths. The owner restores the checkout and then runs `batch audit resume`.

A failed read stops the run as `paused` with reason `checkout-read-failed`. A read that timed out counts as failed, unless a command that exited 0 proves a change. Its reason names the exit code of each deciding Git command. It keeps the saved findings and runs no consolidation or creation. The owner runs `batch audit resume`, which reads the checkout again.

A cancel that ends on a checkout stop records `interrupted` with exit 130. After a proven change it still discards the saved findings and the approval. After a failed read it keeps them.

After either stop, no later reviewer runs, and the runtime deletes or restores nothing. A fatal snapshot failure stops the run before another reviewer. A resume reuses a saved result only when it names the current revision. Otherwise the reviewer runs again, including the reviewer of a failed post-reviewer read.

Each reviewer returns a fenced JSON document with a `findings` array of `title`, `body`, and `evidence` entries. A turn that fails, returns no string, or returns no valid document is a failed audit. No consolidation and no issue starts until every requested audit succeeds.

After every audit succeeds, the consolidation runtime runs a match phase, a link phase, and a merge phase. The runtime numbers flattened reviewer findings from zero within the current result generation. Match calls pair finding groups with issue groups and return only `id` to `existingIssue` matches. A match reply with a doubled id rejects the whole reply and pauses before any creation. A finding matched by any call links that issue, and the lowest issue number wins a conflict across calls. Each match call compares every finding in its group with every issue in its issue group.

When recovery discards reviewer results, the runtime clears stored source ids from pending, created, and issue entries. The link phase matches the phase-one unmatched findings against the phase-one linked issues. Each linked issue goes as a compact row whose matched finding titles split at single-title granularity when needed. The link phase uses the match reply format and validates against its finding group and linked-row group. A finding linked by the link phase creates no issue. A recorded entry without source ids matches fresh findings by title, and an entry with source ids matches by id.

The merge phase receives only findings still unmatched with their ids. It returns merged findings whose `sources` arrays list their source ids. It keeps every item someone can act on that any reviewer reported, even outside the focus. It never drops a finding because it is not a defect. The runtime limits each merge call to 100 findings and splits unmatched findings when they pass the bound or number over 100. Duplicates across merge groups are not merged.

Phase 2b rejects more than 100 findings and any entry without a non-empty title or body. It rejects a title over 256 characters and an unknown `existingIssue` value. A valid `existingIssue` links that snapshot issue and creates no issue.

The consolidation prompt sends issues as compact rows `#<n> [OPEN] <title>` or `#<n> [CLOSED] <title>`. Findings stay JSON with no indentation. Each prompt holds at most 64,000 UTF-8 bytes, including linked rows in the link prompt. Consolidation prompts clip the escaped focus to 8,000 UTF-8 bytes with a marker.

The planner compares a candidate group with its two halves only when the whole plan needs more than one call. It uses the halves only when their total prompt bytes are strictly fewer. A group of two or more findings is a candidate only when it fits beside every row, so it never causes a clip. For each candidate, the planner packs row groups with arithmetic over the bytes left beside that group. Every group meets every row and matched title. A phase-one issue row stays atomic, and each linked row splits at single-title granularity into the issue snapshot row plus one title.

For a single finding, every row that fits beside its full text gets a call with the full text, even when that needs many calls. Rows that its full text does not fit beside go to calls that hold the clipped finding, packed together. A finding is clipped only for those rows.

In a match or link call, the escaped JSON of a clipped finding holds at most half of 64,000 bytes. It also fits beside the rows of that call. A long row shrinks the clip only in the call that holds that row. The body stays full while it fits with empty evidence, and the evidence takes the room left.

Phase 2b has no issue rows, so it clips an over-bound single finding to the full bound. The body is clipped only when its full text does not fit with empty evidence. A nonempty cut prefix gets the truncation marker, and text cut to nothing becomes empty. A cut never splits a surrogate pair. The runtime throws the error `the consolidation prompt cannot fit within its byte bound` when even an empty finding fails to fit.

The runtime keeps stored findings unclipped. A created issue with one clipped source uses the original stored body and evidence. A multi-source merged finding appends only the original text of each clipped source to its body.

The runtime then creates one issue per finding that no issue covers. A finding with a named existing issue links that issue. A finding whose title exactly equals an open or closed issue also links that issue, even when the worker named none. Otherwise the runtime creates the issue with `gh issue create`; the body carries the audit id, a stable finding identity, and the revision.

Before the write the runtime records that identity, and on a retry it reads the issue bodies and adopts the issue whose body carries it. The identity does not depend on the current title, so a reworded re-audit links the same issue instead of creating a duplicate. The worker never writes to GitHub.

A failed audit pauses the run and creates no issue. `batch audit resume` retries only the reviewers that failed, then continues. `batch audit approve` records the owner's approval of the partial results, consolidates only the audits that succeeded, and continues. The approval is bound to the exact failed reviewer set and audited revision. A changed set, a changed revision, or a checkout drift discards it and requires a new approval. An approval never covers a failed consolidation.

The audit store is `<runs root>/batches/audits/<audit id>.json`. It holds the revision, work tree identity, every reviewer result, the consolidation, the stored issue list, each created issue, and the frozen issue set. It is written atomically and only on a change; `batch audit status` writes nothing. After creation the issue set is frozen: a later `resume`, `approve`, or `status` changes no entry and creates no issue.

Exit codes:

- `0`: the audit created its issue set, or `remove` deleted a finished audit.
- `1`: the audit paused at a failed audit, a failed consolidation, a failed read, or a failed creation. It also stopped as `needs-owner` at a changed checkout, or `remove` kept the audit.
- `2`: a refused setting, or a refusal before any state write.
- `130`: SIGINT ended the audit. On Windows, Ctrl+Break counts as a SIGINT. A console close forces this exit unless Windows ends the runtime first.

The audit keeps its work tree and store for inspection until the owner removes them. `agent-loop batch audit remove --audit <id>` removes both only for a finished audit: status `created`, a frozen issue set, and no unreconciled issue write. It removes the work tree first, then the store, and the audit root only when it is empty. A `paused`, `needs-owner`, `interrupted`, or running audit, and an audit whose issue write is unreconciled, keeps both and the summary names the reason. The removal checks the recorded path, root, identity, registration, frozen revision, cleanliness, and work-tree lock, and it follows no link or junction. When that removal fails, the store stays and the summary reason states the registration result above, with the Git error redacted. The owner removes a leftover directory by hand after the process that holds it ends, then runs `batch audit remove` again. When Git still lists a work tree whose directory is gone, a retry is refused with `Git still registers the work tree`, or `the work tree is locked by a live run` for a locked one. The removal runs no prune: the owner runs `git worktree prune`, after `git worktree unlock <path>` when it is locked, then runs `batch audit remove` again. The audit creates no label, comments on no issue, and edits no issue.
