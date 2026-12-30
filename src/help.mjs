import { supportedAgents } from "./agents/index.mjs";

// Wraps option description text to the column that follows the flag name.
function wrapHelp(text, width = 66) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  lines.push(line);
  return lines.join(`\n${" ".repeat(32)}`);
}

// Option text shared by both option lists in `printHelp`.
const TEST_CMD_TEXT =
  "Run this command through the platform shell (/bin/sh -c, or cmd.exe on Windows) in --cwd before each reviewer turn, outside the reviewer sandbox. The exit code and an output tail go to the reviewer prompt as advisory evidence. This flag is the only source of the command. It runs with the environment of the runtime, so keep secrets out of the command text. It runs inside a machine-wide test slot (see test-slot); a slot wait that reaches AGENT_LOOP_TEST_SLOT_WAIT (default 1800 seconds) runs no command and reports slot-timeout, which is neither a pass nor a failure.";
const TEST_CMD_TIMEOUT_TEXT =
  "Bound on one --test-cmd run. Defaults to 600. The command's own process group (POSIX) or process tree (Windows) is killed at the bound, and the run reports timed out. An unkilled command settles in 10 s or more. An orphan that left the group, or whose parent exited on Windows, can survive (ADR 0017). Requires --test-cmd.";
const CONTEXT_LIMIT_TEXT =
  "Context limit of each role, set through the compaction setting of its CLI: 100000 or more, or off, default 200000. An operator CLAUDE_CODE_AUTO_COMPACT_WINDOW wins over the default, but not over this flag. In a nested run, a value equal to the one that the outer run set is not an operator value. OpenCode keeps a smaller model limit and an operator limit.input, and the limit has no effect when automatic compaction is off in the CLI. Copilot CLI, Antigravity, and Muse Code are not covered, and the run warns once.";
const REVIEWER_SANDBOX_TEXT =
  'Sandbox of each Codex reviewer turn: read-only or workspace-write. With no flag the reviewer runs with no sandbox (sandbox_mode="danger-full-access"), so it can run the test suite and gh pr checks. Its shell commands can write anywhere the user can write and reach the network, and the mutation check is the only edit guard (ADR 0038). read-only is the earlier default. workspace-write keeps network access off for the shell commands that the sandbox runs. That limit covers shell commands only: model-side tools such as web_search and other channels outside the sandbox are not blocked. A user Codex execpolicy rule that allows bash -c, sh -c, or zsh -c is an exception (ADR 0019). Needs --reviewer codex. The orchestrator turns stay read-only, and the mutation check still halts the run on a change (ADR 0019, ADR 0038).';

/** Prints the `agent-loop` usage text to stdout. */
export function printHelp() {
  console.log(
    `
Usage:

  agent-loop \\
    --orchestrator codex \\
    --worker claude \\
    --reviewer agy \\
    --task "Implement the change."

  agent-loop role dispatch --role worker --prompt-file prompt.txt

  agent-loop --version
  agent-loop role --help

The orchestrator selects actions (run_worker, run_reviewer, finish, abort).
The runtime enforces step limits and mutation boundaries.

Subcommands:

  agent-loop role               Run dispatch, finish, abort, extend, declare-pr,
                                refresh-local, set-model, wait-checks, overlap, or
                                remove-state. All but wait-checks and overlap act on a run,
                                from a lifecycle state file (see below); wait-checks reads
                                required checks, and overlap compares the changed files of
                                two or more work trees. remove-state deletes the state
                                directory of a terminal run. One JSON object on stdout,
                                except --help, which prints plain usage; logs on stderr.
  agent-loop status             Show every batch and role run in the runs root: an
                                interactive view in a terminal, else one JSON document.
                                --json prints the document in a terminal. Changes
                                nothing.
  agent-loop install            Install harness entry points and parent guards at user
                                scope. Interactive, or --harness <list> --yes.
                                Accepts -y, --dry-run, and --verbose.
  agent-loop uninstall          Remove the installed entry points and guards. Restores
                                files that install changed.
                                Accepts --harness <list>, -y, --dry-run, and --verbose.
  agent-loop test-slot          Run one command while fewer than N machine-wide test
                                slots are held by live owners. One quoted argument runs
                                through the platform shell, and two or more arguments
                                after -- (-- <executable> <arg> [<arg>...]) run without
                                a shell. --slots <n> (env AGENT_LOOP_TEST_SLOTS, default
                                1) and --wait <seconds> (env AGENT_LOOP_TEST_SLOT_WAIT,
                                default 1800), where a flag wins over its env. --if-held
                                runs the command directly while no slot is held. It
                                exits with the command's code, 75 on a wait timeout, 64
                                on a usage error, or 130 or 143 on a signal. See
                                agent-loop test-slot --help.
  agent-loop body-lock          Run one command or body edit under the machine-wide exclusive
                                lock of one issue or pull request body, and see agent-loop
                                body-lock --help. Requires --repo <owner>/<repo>,
                                case-insensitive, and --number <n>, with --wait <seconds> (env
                                AGENT_LOOP_BODY_LOCK_WAIT, default 300), and no attempt starts
                                at or after the bound. The command never runs after a timeout,
                                and exits are command code, 75, 64, 1, 130, or 143. The read form
                                --read <file> writes the body, and the replace form --replace
                                <first file> <edited file> checks, prints, writes, and reads
                                back. Append mode reads, appends, writes, and re-reads using
                                repeatable --append <line> or --append-file <path>, which is the
                                safe input for a line with shell characters. A quoted argument
                                runs in the shell, and two or more after -- run without a shell.
  agent-loop body-diff          Compare two files as latin1 bytes with line endings included. It
                                prints each changed line as a - or + JSON-quoted line, with \\r
                                visible. It exits 0 only for equal files, 64 on a wrong argument
                                count, and 1 when a file cannot be read or the files differ.
  agent-loop batch start        Run one foreground batch: one headless loop per selected
                                item, each in its own work tree, at most --loops at once.
                                Requires --repo <main work tree> and exactly one selection:
                                --issue <n> (repeatable), --from-audit <audit id> for the
                                frozen set of a created audit, or --items-file <path> for a
                                JSON list of {kind, number|text, mode, task, id}. A kind is
                                issue, pr, or task. The default mode is work-first for an
                                issue or task and review-first for a pull request. A task
                                item needs a short unique id; its branch is
                                batch/<batch id>/task-<id> and its work tree is task-<id>.
                                Turn a mixed request into one --items-file list: a local
                                item becomes a task with a unique id, a pull request
                                becomes a pr item, and an issue becomes an issue item.
                                Also requires --orchestrator, --worker, --reviewer,
                                --loops <1-64>, and --max-steps. Accepts --base,
                                --work-tree-root, --skip-adr <n>, --task-template,
                                --require-specification,
                                --setup-cmd, --setup-timeout, --test-cmd,
                                --test-cmd-timeout, --timeout, --reviewer-sandbox,
                                --reviewer-workspace-write, --report-format json,
                                --worker-no-shell, --worker-no-browser,
                                --no-copy-local-files, --context-limit-tokens,
                                the --<role>-model and
                                --<role>-effort flags,
                                --fallback-worker-model <model>, and --fallback-reviewer <cli>
                                with an optional --fallback-reviewer-model and
                                --fallback-reviewer-effort. A
                                fallback model or effort needs --fallback-reviewer, and a fallback
                                whose CLI and model equal the reviewer's is refused with exit 2
                                before any state write. --fallback-worker-model keeps the worker
                                CLI and effort. It needs a worker CLI whose adapter reports
                                refusedModel (codex, opencode, copilot, or muse). It must differ
                                from the worker model. Otherwise it is refused with exit 2
                                before any state write. A stored --reviewer-sandbox of read-only or
                                workspace-write with a non-Codex fallback is also refused, and the
                                refusal names --reviewer-sandbox. The same refusal applies to a
                                continuation only after that stored refusal. A reviewer CLI or
                                model change without that stored refusal is refused with exit 1. A
                                none mode is cleared on the allowed switch. The shared checks of
                                docs/reference/batch.md can stop each batch launch, relaunch, and
                                continuation that this help describes. A loop's final
                                attempt can end aborted, with a reviewer turn as its last child
                                turn. When that turn holds "refusal": "provider-safety", live
                                settlement of the proven abort can select one relaunch. The
                                relaunch uses a set fallback reviewer, for the same task, on the
                                same work tree and branch. It goes through the normal reconcile and
                                resume path. A second refusal, another abort, or no fallback keeps
                                the failed loop. An accounted final abort on a worker
                                turn with refusedModel records the configured transcript worker
                                model as refused, with null for the CLI default. It can
                                select a usable --fallback-worker-model for a continuation on the
                                same transcript, work tree, branch, and pull request. That
                                continuation keeps any uncommitted edits of the refused turn. An
                                accounted final aborted attempt ending on a worker turn with
                                transient no-route can select a usable fallback too.
                                A main work tree change keeps the owner stop first.
                                An unusable fallback at the final read starts nothing.
                                It records no refused model, so each fresh item still starts with
                                the primary model.
                                A worker turn with quotaResetAt records the model and reset time
                                apart from refused models. That loop can select a usable fallback,
                                or stop needs-owner with reason worker-rate-limited. A main work
                                tree change takes the owner stop first. A malformed manifest entry
                                is ignored with a warning.
                                Only an item with no earlier attempt starts with the fallback after
                                that refusal, or is skipped when the selected model is refused. A
                                fresh queued item uses a usable fallback while its primary model is
                                refused or rate limited. With a rate-limited primary and no usable
                                fallback, it starts on the primary, and its own stop follows the
                                owner rule. A refused primary with no usable fallback skips the
                                item, also when it is rate limited. A started loop changes only after its own refusal,
                                no-route, or rate-limit abort, or when its running child switches
                                after repeated worker timeouts. The setting and refused models
                                survive batch resume. When no fallback is set or the fallback is
                                refused too, the failed loop names the refused model. Fresh queued
                                items that run a worker end skipped naming the unavailable model.
                                No worker model refusal skips a review-only item. For a refusal, a
                                missing or refused fallback keeps the failed result and names the
                                refused model.
                                A continued run keeps the reviewer CLI, model, and effort exactly,
                                except after that stored reviewer refusal, when the reviewer CLI or
                                model may change with its effort. A manual --continue-from takes a
                                new worker model when the latest worker turn was refused. The same
                                applies after a transient no-route or quotaResetAt worker turn, with
                                the same worker CLI and effort. Each
                                starts a new session; an effort-only change stays refused. The
                                change is recorded in modelChanges and a reviewer CLI change in
                                cliChanges.
                                A linked --repo, two
                                selection flags, a duplicate item, an unknown kind or mode, a
                                task item without a unique id, a paused or needs-owner
                                audit, an unreconciled audit write, an unknown task placeholder,
                                or a work-tree root inside a Git work tree is refused with
                                exit 2 before any claim, work tree, checkpoint, or child exists.
  agent-loop batch status       Read a batch and write nothing. --batch <id> prints compact
                                one-line JSON without task text or items. --full prints the full
                                indented JSON, with items, task text, and whole path lists. With
                                no id it lists one compact entry per batch, newest first, with
                                loop status counts. The compact form bounds path lists to 20
                                entries with a total field, and start and resume summaries use
                                the compact loop entry. A loop entry names a pending decision,
                                its options, its recommendation, and a required merge.
  agent-loop batch resume       Continue an interrupted batch with the remaining step
                                budget. Requires --batch <id>. A live owner is never
                                restarted. A pending decision stays pending until answered.
                                Exits 0 when every item succeeded, was skipped, or was
                                stopped by its owner. It exits 1 on a failed loop or an owner
                                decision or merge, 2 for a refused setting, and 130 on SIGINT.
                                On Windows, Ctrl+Break acts as SIGINT, and a console close
                                acts as two SIGINT presses. Windows can end a closed batch
                                before it exits 130.
  agent-loop batch answer       Answer one pending decision with one listed option.
                                Requires --batch <id>, --decision <id>, and --option <key>.
                                An unknown, answered, or foreign decision exits 2 and
                                writes nothing.
  agent-loop batch stop         Stop one item of a running batch and leave every other loop
                                running. Requires --batch <id> and --item <item id>, the
                                identity batch status shows: an issue number, pr-<n>, or
                                task-<id>. Accepts --reason <text>, --keep-claim (default),
                                and --release-claim. The two claim flags cannot be combined.
                                The stopped loop keeps its work tree, branch, and pull
                                request; the checkpoint records its reason and claim. On an
                                item already stopped, --release-claim releases only its kept
                                claim and changes only claimState; --reason keeps the stored
                                reason.
  agent-loop batch set-task     Replace the task text of a queued, waiting, paused, or
                                running item. Requires --batch <id>, --item <item id>, and
                                exactly one of --task <text> or --task-file <path>. A
                                running loop's child is stopped alone and the loop returns
                                to the queue with its remaining steps. The replacement is
                                stored in the batch state and batch status shows its source.
  agent-loop batch remove       Remove the store of a completed or failed batch. Requires
                                --batch <id>.
                                It deletes only the batch store, after every loop is terminal
                                and no pending decision, live claim or reclaimable stale claim
                                of this batch, live supervisor or lock, or work-tree root keeps
                                it. A dead claim of this batch keeps the store for a failed
                                loop, and for a stopped loop until agent-loop batch stop
                                --batch <id> --item <item> --release-claim releases it. A
                                running, interrupted, needs-owner,
                                paused, or otherwise unfinished batch keeps the store and
                                exits 1 with the reason. A linked batches or store directory is
                                refused with exit 1. A failed rename keeps the store; run the
                                same command again later. A failed delete after the rename
                                leaves a tombstone; run the same command again to finish it.
                                An unknown or invalid id exits 2. It deletes no claim and
                                follows no link or junction.
  agent-loop batch audit start  Run two or more read-only reviewers on one frozen revision,
                                then one consolidation worker, then create one issue per
                                finding that no open or closed issue covers. Requires
                                --repo <main work tree>, --reviewer <cli> (repeatable, at
                                least twice), and --worker. Accepts --base,
                                --work-tree-root, --setup-cmd, --setup-timeout, --timeout,
                                --reviewer-sandbox, --reviewer-workspace-write, a
                                --reviewer-model or --reviewer-effort after each
                                --reviewer, --worker-model or --worker-effort,
                                and --focus <text> or --focus-file <path>. The two focus
                                flags are mutually exclusive, and an empty focus is refused.
                                A focus is the only reviewer goal; without one, reviewers
                                report any item someone can act on, defects included. The
                                focus is stored, so resume and approve reuse it and status
                                shows it. A failed audit creates no issue until
                                batch audit resume succeeds or batch audit approve
                                accepts the partial results. A changed audit checkout
                                stops the run for the owner and deletes nothing. Exits 0
                                when the issue set is created, 1 when the audit paused or
                                needs an owner, 2 for a refused setting, and 130 on SIGINT.
  agent-loop batch audit status Read an audit and write nothing. --audit <id> names one;
                                with no id it lists the local audits, newest first.
  agent-loop batch audit resume Retry the reviewers and the consolidation that failed, then
                                continue creation. Requires --audit <id>. On Windows,
                                Ctrl+Break cancels an audit as SIGINT does, and a console
                                close forces its exit.
  agent-loop batch audit approve
                                Record the owner's approval of partial audit results, then
                                consolidate and create from the audits that succeeded.
                                Requires --audit <id>. It never approves a failed
                                consolidation.
  agent-loop batch audit remove Remove the work tree and store of a finished audit. Requires
                                --audit <id>. A paused, needs-owner, or interrupted audit,
                                and one whose issue write is unreconciled, keeps both and
                                exits 1. The delete follows no link or junction.
  agent-loop harness-check      Exit 0 only when the nearest harness process above the
                                shell matches the named harness, 3 when another harness
                                is nearest, and 1 when the check cannot run or finds no
                                harness ancestor. Used by the Claude, Codex,
                                Antigravity, and Muse skills.

Role operations:

  dispatch (default)            Run one --role turn for the run state at --cwd.
  finish                        End the run. The summary arrives as JSON on stdin, with
                                five required keys and an optional notes key. An optional
                                unresolvedCompare boolean beside the keys records an
                                unresolved PR-head compare. Exits 0 for that marker,
                                where the headless loop exits 4.
  abort                         End the run with --reason.
  extend                        Raise the step budget of a non-terminal run to
                                --max-steps, on the same state file, so the stored
                                role session ids stay. The value must exceed both
                                stepsUsed and the current budget. The caller
                                must pass the run's stored --parent-session id; the
                                check compares that id only.
  declare-pr                    Set the run PR once, after init, on a non-terminal run
                                that declared none, for a task whose worker opens the
                                PR. Needs --pr and the stored --parent-session id.
                                Refuses a run that already has a PR, a terminal run,
                                and review-only. The run then ends only through
                                --require-ci <pr> for that PR.
  refresh-local                 Record a hand refresh of one copied local file on a
                                non-terminal run. Copy the main work tree source over
                                the run copy and store the new hash, so a later
                                envelope stops reporting it. Needs --path and the
                                stored --parent-session id. Refuses a path that init
                                neither copied nor adopted, a missing or linked side,
                                and a copy that a turn changed. Refuses a terminal run
                                and a child role.
  set-model                     Replace one role model, or the reviewer or worker CLI
                                with a model, on an active run. Needs exactly one of
                                --worker-model or --reviewer-model and the stored
                                --parent-session id.
                                --reviewer <cli> changes the reviewer CLI on a latest
                                provider-safety refusal. --worker <cli> changes the
                                worker CLI on a latest refusedModel, no-route, or
                                quotaExhausted turn, or with --user-approved.
                                --worker requires --worker-model. A changed CLI needs
                                a supported target and valid model and effort. A
                                worker CLI target must keep stored worker restrictions.
                                An omitted effort clears it. The same CLI is not a CLI
                                change. A same-CLI model change keeps the session when the role
                                has no ok turn, except a worker whose latest turn has
                                transient no-route or quotaExhausted and a reviewer whose
                                latest turn has refusal provider-safety. Every other allowed
                                change starts a new session for the changed role.
                                A recognized model refusal on the first turn of the
                                role charges no step.
  wait-checks                   Wait for the required checks on --pr to settle, inside
                                --timeout seconds, and print their states with a
                                timedOut flag. The bound starts at command entry
                                and covers work-tree validation and every read;
                                a read that reaches it is stopped and given five
                                seconds to exit, and an exit the command could
                                not observe is reported as
                                childExitUnconfirmed. The total bound is
                                --timeout plus five seconds. With --all it waits
                                on every check of the PR head, not only the
                                required ones. Check states are read from the
                                commit by SHA; head names that commit. A failure
                                that gh pr checks lists settles the wait and is
                                reported in prFailures, apart from checks, because
                                it is not pinned to head.
                                --head <sha> keeps the wait going until the PR
                                head is that commit.
                                Reads status only, so it needs
                                no run state and changes nothing.
  remove-state                  Remove the state directory of a finished, aborted, or
                                halted run. --cwd names the work tree, which need not
                                exist, and must use the init spelling. A non-terminal
                                lifecycle keeps it, and so does a missing or unreadable
                                state file, a held state lock, a link or non-directory
                                at the path, a recorded live child process, a live
                                Claude session holder, or a failed process-table read.
                                The envelope is {status, removed, lifecycle?, reason?,
                                tombstones?}; a kept directory exits 1, and a --cwd with
                                no state directory touches only leftovers. The command
                                never creates the state directory. A failed delete names
                                the leftover and a retry can remove it. The delete
                                follows no link or junction. The command also tries to
                                remove the session entries of this run under the parent
                                sessions that its state files name, then each emptied
                                directory. A per-session entry lock covers both. A failed
                                cleanup leaves the retry tombstone.

Role flags:

  --role worker|reviewer        Role to dispatch. Required for dispatch.
  --cwd <directory>             Target work tree. Must be inside a Git work tree.
                                Defaults to the current directory. Repeat it on overlap,
                                which needs two or more; duplicate work trees merge to one
                                entry, named by the first spelling.
  --parent-session <id>         ${wrapHelp(`Required on the init call, on extend, declare-pr, refresh-local, and set-model. The harness session id is the value that the parent-edit guard matches. Later calls reject a changed value. Extend, declare-pr, refresh-local, and set-model refuse a mismatch. The headless form (no subcommand) is the explicit unguarded path.`)}
  --task / --task-file / --mode / --max-steps / --timeout
  --worker / --worker-model / --worker-effort / --worker-no-shell / --worker-no-browser
  --isolate-roles <list>
  --reviewer / --reviewer-model / --reviewer-effort / --reviewer-sandbox / --reviewer-workspace-write
  --no-copy-local-files
                                ${wrapHelp(`First (init) call only. Later calls read these from the state file and reject any attempt to change them. Only extend takes --max-steps after init, and only set-model takes a role model.`)}
  --worker-no-shell             ${wrapHelp(`Init only: deny process-launch tools on worker turns through the CLI's own flag or config, while file, connector, and fixed-program tools keep access. Accepted for --worker are claude, copilot, and opencode; codex, agy, muse, and any other worker CLI and a run with no --worker are refused at init before state. Copilot CLI denies shell and excludes lsp, extensions_manage, extensions_reload, dynamic_workflows_manage, run_dynamic_workflow, and computer-use-exec_js. OpenCode pins build and denies bash, subagent, opencode_session_create, opencode_session_prompt, opencode_worktree_create, automation_create, automation_update, automation_resume, and opencode_api. A worker build turn also removes the built-in worktree_remove tool with a private plugin, and does not start without it. Other automation actions such as automation.list stay allowed, and a managed allow for the same agent can restore a denied action.`)}
                                ${wrapHelp(`On runs with this flag, the runtime also captures one immutable baseline of CLI startup files after any copy of ignored local files and before the first agent process (headless: written to the transcript only with --transcript; otherwise kept in memory and not continuable), and refuses later processes until changed paths are restored (ADR 0317; a refusal, read error, or parse error found before the turn charges no step, while one found at the spawn keeps the step charged, whatever caused it; a plugin named by a settings file, marketplace, install record, or OpenCode config entry that covers the work tree root or an ancestor refuses start until you uninstall the plugin and remove each setting that enables it, or run in a work tree outside its directory; for an OpenCode config entry, remove the plugin entry from that file instead). The state records the policy, headless and batch accept the flag, and a reviewer turn keeps its guard.`)}
  --worker-no-browser           ${wrapHelp(`Init only. Deny the browser access of every worker turn through the worker CLI's own flag or config: a built-in tool that fetches a URL or searches the web, and a browser automation tool that the CLI ships or enables. The file read and edit tools and the MCP connector tools keep their access, and a reviewer turn keeps its own guard. Accepted for --worker claude, copilot, and opencode; codex, agy, muse, and any other worker CLI are refused at init before any state is written, because the runtime cannot prove their denial, and so is a command with no --worker. For Claude Code it denies WebFetch and WebSearch and switches off Claude in Chrome; for Copilot CLI it excludes web_fetch, web_search, fetch_copilot_cli_documentation, the 7 tools of the built-in Browser Use and Computer Use plugins, and extensions_manage, extensions_reload, dynamic_workflows_manage, and run_dynamic_workflow; an operator MCP server keeps its other tools, but a tool whose model-facing name equals one of the excluded built-in names is excluded too, because the CLI cannot tell them apart. For OpenCode it pins the build agent on a worker turn and the plan agent on a read-only worker probe. The runtime agent entry denies the webfetch, websearch, and browser actions, and the delegation actions opencode_session_create, opencode_session_prompt, automation_create, automation_update, automation_resume, opencode_api, and subagent. The CLI applies that entry after every operator permission layer. A later rule, such as a managed per-agent allow in the administrator-managed OpenCode configuration, can restore the action. On runs with this flag, the runtime also captures one immutable baseline of CLI startup files after any copy of ignored local files and before the first agent process (headless: written to the transcript only with --transcript; otherwise kept in memory and not continuable), and refuses later processes until changed paths are restored (ADR 0317; a refusal, read error, or parse error found before the turn charges no step, while one found at the spawn keeps the step charged, whatever caused it; a plugin named by a settings file, marketplace, install record, or OpenCode config entry that covers the work tree root or an ancestor refuses start until you uninstall the plugin and remove each setting that enables it, or run in a work tree outside its directory; for an OpenCode config entry, remove the plugin entry from that file instead). It combines with --worker-no-shell. Each flag denies only its own set. A shell command can still fetch a URL, and an operator-configured MCP connector stays available with its network access, so neither flag alone makes a run offline. The state file records the policy, an omitted flag keeps the stored value, and a later call cannot turn it on. The headless agent-loop command and batch start accept the same flag. A review-only batch item runs no worker turn, so its child receives no flag.`)}
  --isolate-roles <list>        ${wrapHelp(`Init only: deny MCP servers, skills, and slash commands on each named Claude role turn. A named reviewer keeps only Bash, Read, Grep, and Glob, and on Windows also PowerShell. A named worker keeps every built-in tool, and CLAUDE.md files still load. The list names worker and reviewer; orchestrator is refused for role dispatch. Each named role must run the claude CLI, and a named role without its CLI is refused. The state records the list, and a later call keeps it or refuses another. A named role on muse is refused, because no isolation form for Muse Code is verified (ADR 0400).`)}
  --copy-local-path <path>      ${wrapHelp(`Role init only. Repeatable. Add one ignored path of the main work tree to the local-file copy, for example a downloaded specification directory. The path is relative to the main work tree. An absolute path, or a path that leaves the tree or passes through a symlink or junction, is refused. A path that holds a tracked file or a file that is not ignored is refused.`)}

                                ${wrapHelp(`So is use with --no-copy-local-files. The refusal happens before any state is written. Every copy rule applies. The init envelope lists the copied and already existing files in localFiles.`)}
  --base <ref>                  overlap only: the base branch, tag, or commit that the
                                runs share. Defaults to refs/remotes/origin/HEAD; a work
                                tree without it is unknown and suggests --base. Every work
                                tree must resolve it to the same commit. overlap accepts no
                                --parent-session and refuses every other flag.
  --reason <text>               abort only: the reason recorded on the run. Required for abort.
  --verbose                     Enable debug-level lifecycle logging.
  --prompt-file <path>          Prompt source. Default is stdin.
  --transcript <file>           Append invocation and result events (JSON lines).
  --resume-interrupted          Explicitly continue after an uncertain previous turn.
  --require-accept              finish only: refuse unless the latest reviewer turn
                                accepted the current exact state, with a non-empty checks value
                                (work-first and review-first).
  --pr <pr>                    init or declare-pr. Declares the run PR work on this pull
                                request, so a finish must end through the
                                --require-ci <pr> gate for the same PR. Refuses a
                                finish with no such gate and a finish that sets
                                unresolvedCompare. A base branch whose required-check
                                sources each state that it holds none does not
                                refuse it; the gate passes on the PR head, the
                                clean reviewed tree, and the merge state, and
                                records that no required check exists. A repository
                                whose rulesets are unreadable to the gate, such as a
                                private Free-plan repository, refuses a declared
                                run, so init and declare-pr refuse --pr there before
                                any state is written: omit --pr. Later
                                calls read it from the state file and reject any
                                attempt to change it, except declare-pr on a run
                                that has none. declare-pr and wait-checks also take it.
  --path <relative path>        refresh-local only: the copied or adopted local file to
                                record. It must be a path that init copied or adopted,
                                with a stored hash.
  --all                         wait-checks only: wait on every check of the PR head,
                                not only the required ones.
  --expect <check name>         wait-checks only, with --all, repeatable: the wait
                                does not settle as a pass until each named check has
                                a check run on the PR head, matched by exact name
                                (trimmed, case-sensitive, any app); a commit status
                                never matches. A check that never registers
                                ends the wait at the bound with timedOut: true and
                                the name in awaiting. A failing check still settles.
  --head <sha>                  wait-checks only: a full lowercase commit SHA. The wait
                                reads no checks until the PR head is that commit, and
                                a wait that reaches the bound first returns
                                timedOut: true with head null and no checks.
  --timeout <seconds>           wait-checks: bound on the wait. Defaults to 300. 0 is
                                refused, because the wait must stay bounded.
  --outcome-rules <mode:waits:all>
                                wait-checks only: add outcomeRules, the orchestrator
                                rules for the outcome, to the envelope. The headless
                                prompt passes it as <gate|compare>:<waits>:<all|none>.
  --require-ci <pr>             finish only: refuse unless the PR head matches the
                                reviewed commit, the reviewed tree is clean, the PR is
                                not behind its base under a strict rule, has no merge
                                conflicts, is not blocked, and every required check
                                passed on the commit GitHub evaluates. An app-qualified
                                required check must pass on a check run from that app.
                                A base branch whose required-check sources each
                                state that it holds none has no check to wait for,
                                so the gate passes on the PR head, the clean
                                reviewed tree, and the merge state, and the run
                                records the absence. Refuses a
                                finish that also sets unresolvedCompare.
  --compare-head <pr>           finish only: refuse unless the PR is open, its head
                                matches the reviewed commit, and the reviewed tree is
                                clean (a closed or merged PR refuses). Reads
                                no required-check source and claims no check result, so
                                it serves a repository whose required-check sources are
                                unreadable, such as a private Free-plan repository.
                                Records headCompare: "verified" in the envelope and the
                                state file. Refused with --require-ci, with
                                unresolvedCompare, and by a run that declares a PR.
  --test-cmd <command>          ${wrapHelp(`init only. ${TEST_CMD_TEXT} The state file holds only a digest, so pass the same --test-cmd on every reviewer dispatch; a changed or missing value is refused.`)}
  --test-cmd-timeout <seconds>  ${wrapHelp(TEST_CMD_TIMEOUT_TEXT)}
  --reviewer-sandbox <mode>     ${wrapHelp(`init only. ${REVIEWER_SANDBOX_TEXT} A later call can repeat the stored value or omit the flag, and any other value is refused.`)}
  --reviewer-workspace-write    Alias of --reviewer-sandbox workspace-write.
  --report-format json ${wrapHelp("init only. Default: json, which ends each child response with one tagged JSON record. The state file stores the value, --resume-interrupted keeps it, and a later call that names another value is refused.")}
  --session-prompt-bytes <n>    ${wrapHelp("init only. The bound is a positive integer that covers a role session's summed promptBytes. Before a turn raises the sum above n, the runtime starts a fresh session. The fresh session gets the init task and a checkpoint. A fresh session resets the sum. The state file stores the value, and a later call cannot change it.")}
  --context-limit-tokens <n|off>
                                ${wrapHelp(`init only: a later call cannot change the value. ${CONTEXT_LIMIT_TEXT}`)}

Options:

  --orchestrator <agent>        Agent that directs the loop. Required.
  --worker <agent>              Agent that implements changes. Required.
  --reviewer <agent>            Agent that reviews the repository (no tracked or unignored change; see --reviewer-sandbox for codex). Required.
  --orchestrator-model <model>  Model passed to the orchestrator CLI. Optional.
  --orchestrator-effort <level> Thinking effort passed to the orchestrator CLI. Optional.
  --worker-model <model>        Model passed to the worker CLI. Optional.
  --worker-effort <level>       Thinking effort passed to the worker CLI. Optional.
  --fallback-worker-model <model> ${wrapHelp("Model the worker switches to, with a new worker session, after two worker turns in a row end by --timeout. Keeps the worker CLI and effort, must differ from --worker-model, and follows the OpenCode variant and effort checks. A timeout records no refused model. Without it the run changes no model or session.")}
                                ${wrapHelp("It also names the fallback for a batch loop after a worker turn with quotaResetAt.")}
  --worker-no-shell             ${wrapHelp(`Deny the built-in tools of every worker turn that let the model run a program or command of its choice, or that trigger an operator-configured command, through the worker CLI's own flag or config. A tool whose only helper is a fixed program the CLI chooses keeps its access, and so do the file read and edit tools and the MCP connector tools; a reviewer turn keeps its own guard. Accepted for --worker claude, copilot, and opencode; codex, agy, muse, and any other worker CLI are refused before any turn, because the runtime cannot prove their denial. The transcript records the policy, a --continue-from run keeps the stored value, and a continuation that names the flag on a run that stored none is refused.`)}
  --worker-no-browser           ${wrapHelp(`Deny the browser access of every worker turn through the worker CLI's own flag or config: a built-in tool that fetches a URL or searches the web, and a browser automation tool that the CLI ships or enables. The file read and edit tools and the MCP connector tools keep their access, and a reviewer turn keeps its own guard. Accepted for --worker claude, copilot, and opencode; codex, agy, muse, and any other worker CLI are refused before any turn, because the runtime cannot prove their denial. For Claude Code it denies WebFetch and WebSearch and switches off Claude in Chrome; for Copilot CLI it excludes web_fetch, web_search, fetch_copilot_cli_documentation, the 7 tools of the built-in Browser Use and Computer Use plugins, and extensions_manage, extensions_reload, dynamic_workflows_manage, and run_dynamic_workflow; an operator MCP server keeps its other tools, but a tool whose model-facing name equals one of the excluded built-in names is excluded too, because the CLI cannot tell them apart. It combines with --worker-no-shell. The transcript records the policy, a --continue-from run keeps the stored value, and a continuation that names the flag on a run that stored none is refused.`)}
  --isolate-roles <list>        ${wrapHelp(`Deny MCP servers, skills, and slash commands on each named Claude role turn. A named orchestrator or reviewer keeps only Bash, Read, Grep, and Glob, and on Windows also PowerShell. A named worker keeps every built-in tool, and CLAUDE.md files still load. The list names orchestrator, worker, and reviewer, and defaults off. Each named role must run the claude CLI, and another CLI is refused before any turn. A --continue-from run keeps the stored list or refuses another. A named role on muse is refused, because no isolation form for Muse Code is verified (ADR 0400).`)}
  --reviewer-model <model>      Model passed to the reviewer CLI. Optional.
  --reviewer-effort <level>     Thinking effort passed to the reviewer CLI. Optional.

  Model and effort flags record what the caller requested. With opencode and no
  --<role>-model, the adapter passes no --model and OpenCode selects its own
  default, which varies by machine. An explicit --<role>-model passes through,
  and --<role>-effort applies to it as <model>#<effort>. An effort without a
  model is rejected. For a Claude orchestrator or reviewer, haiku runs Sonnet
  (plan mode); a full model id keeps Haiku. A requested Muse model is checked
  against muse exec --list-models before a turn that uses it; a saved passing
  check skips later checks, and a crash before the result is saved can run it
  again. A model not in the list is refused with refusedModel.

  --cwd <directory>             Working directory for the agents. Must be inside a Git work tree. Defaults to current directory.
  --task <text>                 Task description. Required, unless --task-file is given.
  --task-file <path|->          Read the task from a file, or from stdin for -. Replaces --task,
                                and the two cannot be combined. An empty file is refused.
  --worker-note <text>          A statement for the first worker turn of a --continue-from
                                continuation, such as the uncommitted state of the kept work tree.
                                A batch resume passes it for uncommitted edits from a turn under a
                                replaced task or a refused worker turn. It also passes it for a
                                proven interrupted worker turn. Refused without --continue-from, in
                                review-only, and for a blank value.
  --mode <mode>                 Loop policy: work-first, review-first, or review-only, the
                                same values the role subcommand takes. review-only
                                dispatches no worker, so it takes neither --pr, nor
                                --require-accept, nor --require-ci, each refused with the
                                wording the role path uses. At runtime it refuses a
                                run_worker action, and refuses a finish until a reviewer
                                turn has run, whatever that turn returned. With
                                --continue-from, an omitted --mode keeps the mode the
                                earlier transcript recorded and another value is
                                refused first; the flags above are refused after that
                                resolution, for a named or restored review-only mode.
                                Off by
                                default, so a run without the flag keeps the current
                                behavior. A repeated --mode takes the last value, as
                                every other repeated value flag here does.
  --max-steps <count>           Maximum child steps. Defaults to 20. 1 to 9007199254740991.
  --timeout <seconds>           Timeout per agent invocation. Defaults to 3600. 0 disables the bound.
  --transcript <file>           Record execution transcript to a JSON file.
  --continue-from <file>        Continue the earlier headless run whose --transcript file this is, with
                                the new --max-steps budget and the earlier orchestrator, worker, and
                                reviewer sessions. The role kinds, the recorded role models and
                                efforts, and --cwd must equal the earlier run's, or the run is
                                refused before any turn. An omitted model or effort matches only
                                an omitted one. The reviewer CLI or model can change after a final
                                aborted attempt ending with that provider-safety refusal. The worker
                                model can change when the transcript's latest worker turn was
                                refused with refusedModel, failed with transient no-route, or failed
                                with quotaResetAt. That change needs the same worker CLI and effort.
                                A cancel or another ending does not close it. A later worker
                                invocation without a result closes that exception. Each starts a new session, and any
                                other worker change stays refused. For claude, copilot, opencode, and muse, which report the
                                model they resolved, a role whose earlier run recorded one is probed
                                with one read-only turn before any turn of the run, under the
                                mutation check and SIGINT cancel of a child turn. A changed
                                resolved model refuses the run: restore the earlier CLI default
                                or start a new run, because a new --<role>-model value is refused
                                too. A role whose latest recorded turn, failed or not, named no
                                single model, or that has no record, is not checked, and the run
                                warns that the check did not run. codex and agy report no
                                model, so a changed CLI default is not detected for them. The
                                completion gate is restored only when the work tree is the state
                                the earlier run's last reviewer turn reviewed, read from the
                                transcript's events and must equal the gate event that ends it. Otherwise it is reset: no reviewer
                                accept carries over, so a finish after work needs a reviewer turn in
                                this run. Keep --transcript outside the work tree for the restore
                                to apply. The
                                earlier transcript is read once at start, so --transcript can name
                                the same file, and the transcript write is atomic, so a failed write
                                keeps the earlier file.
  --no-copy-local-files         Do not copy local files into a linked --cwd. By default, when --cwd is a
                                linked work tree, the run copies each untracked file of the main work
                                tree that --cwd ignores (agent instructions, harness configuration,
                                .env, .envrc, and the other paths in the reference docs) before the
                                first turn, never overwriting a file and never following a symlink.
                                The transcript names the copied, existing, and skipped paths and never a content.
  --verbose                     Enable debug-level lifecycle logging, including snapshot activity.
  --require-accept              Refuse finish until a reviewer turn reports on the state, and
                                after a worker turn that reviewer turn accepts with a Checks
                                line. Off by default; a repeated refusal, or a refusal with no
                                step budget left, ends the run. A --mode review-only run
                                refuses it outright.
  --pr <pr>                    Declare the run PR work on this pull request. Every finish
                                must end through the --require-ci <pr> gate for the same PR,
                                and a finish that sets unresolvedCompare is refused, because
                                that gate resolves the compare. --pr with --require-ci for
                                another pull request is rejected as a usage error. A
                                declared run with no matching gate cannot finish, and no
                                turn in the run can add the flag. Off by default; a run with
                                neither --pr nor --require-ci keeps the unresolvedCompare
                                marker as the only record of an unresolved compare, until a
                                worker turn opens a PR. The runtime then declares that PR
                                once (ADR 0043). The run then ends through the --require-ci
                                gate for that PR, which the runtime applies (ADR 0045). A
                                --mode review-only run refuses it outright. A run whose
                                repository rulesets are unreadable to the gate, such as
                                a private Free-plan repository, would refuse every finish,
                                so the start refuses --pr there before any turn: omit it. The
                                runtime reads the same sources before it declares a PR that a
                                worker turn opened. It retries a server error (HTTP 500, 502, 503,
                                504) or transport failure inside that read's bound, and returns at
                                that bound plus one child-exit grace; a retry child still exiting
                                there settles in the background. It leaves the run undeclared when the
                                sources are unreadable. A continuation that
                                restored its PR reads nothing at
                                start: the earlier run read at its own --pr start, or before it
                                declared the PR.
  --require-ci <pr>             Refuse finish until the runtime resolves the PR head from
                                this pull request: the PR head must match the reviewed commit,
                                the reviewed tree must be clean, the PR must not be behind its
                                base, must have no merge conflicts, must not be blocked, and
                                every required check must have passed on the commit GitHub
                                evaluates. Refuses a finish that also sets
                                unresolvedCompare. Off by default; without it the
                                unresolvedCompare marker is the only record of an
                                unresolved compare. A --mode review-only run refuses
                                it outright.
  --compare-head <pr>           Refuse finish until this pull request is open, its head equals the
                                reviewed commit, and the reviewed tree is clean (a closed or
                                merged PR refuses). Reads no
                                required-check source and claims no check result, so it serves a
                                repository whose required-check sources are unreadable, such as
                                a private Free-plan repository. A passing finish records a
                                head-compare event and exits 0, distinct from
                                unresolvedCompare (exit 4); a finish that also sets
                                unresolvedCompare is refused. The run names the PR, so use it to
                                update an existing PR. Rejected with --pr, --require-ci, and
                                --mode review-only. A worker-opened PR is not declared in such a
                                run. The transcript records the flag, but --continue-from does
                                not restore it: pass it again, or the continuation runs no
                                runtime compare.
  -h, --help                    Show help. Also valid after role.
  -V, --version                 Print the package version and exit. Must be the first
                                argument.
  --test-cmd <command>          ${wrapHelp(`${TEST_CMD_TEXT} Optional.`)}
  --test-cmd-timeout <seconds>  ${wrapHelp(TEST_CMD_TIMEOUT_TEXT)}
  --reviewer-sandbox <mode>     ${wrapHelp(`${REVIEWER_SANDBOX_TEXT} With --continue-from, an omitted flag keeps the earlier mode, and another value is refused.`)}
  --reviewer-workspace-write    Alias of --reviewer-sandbox workspace-write.
  --report-format json ${wrapHelp("Default: json, which ends each child response with one tagged JSON record. The transcript stores the value, and --continue-from keeps it.")}
  --session-prompt-bytes <n>    ${wrapHelp("The bound is a positive integer that covers a worker or reviewer role session's summed promptBytes. Before a turn raises the sum above n, the runtime starts a fresh session. The fresh session gets the init task and a checkpoint. A fresh session resets the sum. The transcript stores the value, and --continue-from keeps it.")}
  --context-limit-tokens <n|off>
                                ${wrapHelp(`${CONTEXT_LIMIT_TEXT} --continue-from keeps the stored value and its named mark, and a named flag replaces it.`)}

  A value flag also accepts the inline form --flag=value, for example
  --task=-x, which allows a value that starts with a dash. A boolean flag,
  such as --verbose, rejects the inline form.

Environment:

  The loop spawns each agent CLI directly, without a shell. Agents inherit the environment of the process that launched the loop. Start the loop from a shell where direnv or a similar tool already exported the required variables.

Agents:

  ${[...supportedAgents].join("\n  ")}
`.trim(),
  );
}
