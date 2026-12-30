// `agent-loop batch start|status|resume|answer|remove|audit` (adr/0106-foreground-batch-scheduling.md,
// adr/0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md,
// adr/0110-release-batch-slots-on-owner-decisions.md, adr/0205-remove-a-finished-batch-store.md).
// stdout carries one JSON object; progress and logs go to stderr.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setLogsToStderr, logError } from "../lib/log.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { stateRoot } from "../lib/runstate.mjs";
import { holdSleepAssertion } from "../lib/sleep-assertion.mjs";
import { cancelOnSigInt } from "../lib/sigint.mjs";
import { assertOperatorSize } from "../lib/limits.mjs";
import { normalizeStoredIsolateRoles } from "../lib/isolate-roles.mjs";
import { parseBatchArgs, prepareBatch, refuseRootInGitWorkTree, usage } from "./args.mjs";
import { readContextLimit } from "../lib/context-limit.mjs";
import { parseAuditArgs, prepareAudit } from "./audit-args.mjs";
import {
  listAuditStatus,
  newAuditId,
  readAudit,
  readAuditStatus,
  readFrozenIssueSet,
  removeAudit,
} from "./audit-store.mjs";
import { runAudit } from "./audit.mjs";
import { removeBatch } from "./remove.mjs";
import { runGh } from "../lib/checks/gh-api.mjs";
import { answerDecision } from "./decisions.mjs";
import {
  compactBatchStatus,
  compactSummary,
  listBatchStatuses,
  readBatchStatus,
} from "./status.mjs";
import { newBatchId, queuedLoop } from "./loop-records.mjs";
import { runBatch } from "./supervisor.mjs";
import {
  batchPaths,
  listBatches,
  readClaim,
  readLoop,
  readManifest,
  removeClaimText,
  updateLoop,
} from "./store.mjs";
import {
  applyStopControl,
  applyTaskControl,
  CONTROL_TERMINAL,
  createControlRequest,
  isItemId,
  readControlRequest,
  removeControlRequest,
  STOP_REASON,
  supervisorLive,
  withControlGate,
} from "./controls.mjs";

const BATCH_USAGE = `
Usage:

  agent-loop batch start --repo <dir> --issue <n> [--issue <n> ...] \\
    --orchestrator <cli> --worker <cli> --reviewer <cli> \\
    --loops <n> --max-steps <n> [settings]
  agent-loop batch start --repo <dir> --items-file <path> \\
    --orchestrator <cli> --worker <cli> --reviewer <cli> \\
    --loops <n> --max-steps <n> [settings]
  agent-loop batch start --repo <dir> --from-audit <audit id> \\
    --orchestrator <cli> --worker <cli> --reviewer <cli> \\
    --loops <n> --max-steps <n> [settings]

  agent-loop batch status [--batch <id>] [--full]
  agent-loop batch resume --batch <id>
  agent-loop batch answer --batch <id> --decision <decision id> --option <key>
  agent-loop batch stop --batch <id> --item <item id> [--reason <text>] \
    [--keep-claim | --release-claim]
  agent-loop batch set-task --batch <id> --item <item id> \
    (--task <text> | --task-file <path>)
  agent-loop batch remove --batch <id>

  agent-loop batch audit start --repo <dir> --reviewer <cli> --reviewer <cli> \\
    --worker <cli> [settings]
  agent-loop batch audit status [--audit <id>]
  agent-loop batch audit resume --audit <id>
  agent-loop batch audit approve --audit <id>
  agent-loop batch audit remove --audit <id>

The batch runs one headless loop per item in its own work tree, at most --loops at once.
The item list is explicit --issue entries, a JSON --items-file list, or the frozen issue
set of a created audit with --from-audit; exactly one source is required.
An items-file entry is { kind, number | text, mode, task, id }: kind is issue, pr, or
task; mode is work-first, review-first, or review-only; task replaces the template for
that item and renders {issue}, {title}, {branch}, {repo}, and {repoSlug}. {issue} is the
item number, or task-<id> for a free-text task; {title} is the loop title, or the item text
for a free-text task; {branch} is the loop branch; {repo} is the canonical path of the main
work tree named by --repo, so
--repo . renders an absolute path; {repoSlug} is the GitHub OWNER/NAME of the origin
remote, so a gh --repo argument needs {repoSlug}. A doubled brace renders one literal
brace in the template and in a task, so {{mg}} renders {mg}; an unknown single-brace
placeholder is refused, and the message names the escape. An escaped {{issue}} is literal
text. id is required for a task item only. The default mode is work-first for an issue and
a task, and review-first for a pull request.
When the base branch holds an ADR, start fetches origin, resolves the open pull request
list from the origin URL, and reserves one ADR number above every remote branch and every
open pull request head, a fork head included, for each issue or task item in a work mode.
It reads the list twice and accepts only two equal passes, retrying three times, and it
fetches a fork head into a temporary ref unique to the call. A failed or unstable read, a
fork head read, or a temporary ref that cannot be removed is a refusal before any state
write. A canceled read keeps the cancel, so SIGINT exits 130. It stores the number as
adrNumber in the frozen item and the loop checkpoint, so resume and set-task keep it and
status shows it. --skip-adr <n> is repeatable and steps over each listed number without raising
the highest; it applies only at start, and resume keeps the stored numbers. The loop task ends
with one rule line that names the reserved number and asks for that ADR only.
An issue keeps its own branch and eligibility. A pull request runs on its head branch in
every mode. The launch check skips it when that head moved or it is closed. A resumed loop with its
own work tree and a counted attempt skips both frozen-head compares. For that loop, reconciliation
on resume decides the result of a moved head or a closed pull request. A task runs
on branch batch/<batch id>/task-<id> in work tree task-<id>, and in work-first or
review-first it delivers through a pull request with no closing keyword.
Settings: --base, --work-tree-root, --skip-adr <n> (repeatable), --task-template,
--require-specification, --trial-merge,
--trial-merge-all, --setup-cmd, --setup-timeout, --test-cmd, --test-cmd-timeout, --timeout,
--reviewer-sandbox, --reviewer-workspace-write, --report-format json (default json),
--worker-no-shell, --worker-no-browser, --isolate-roles <list>, --no-copy-local-files,
--context-limit-tokens <n|off>, the --<role>-model and
--<role>-effort flags,
--fallback-worker-model <model>, and
--fallback-reviewer <cli> with
an optional --fallback-reviewer-model and --fallback-reviewer-effort. A fallback model or effort needs
--fallback-reviewer, and a fallback whose CLI and model equal the reviewer's is refused with exit 2
before any state write. --fallback-worker-model keeps the worker CLI and effort. It needs a worker CLI
whose adapter reports refusedModel (codex, opencode, copilot, or muse). It must differ
from the worker model. Otherwise it is refused with exit 2 before any state
write. A stored --reviewer-sandbox of read-only or
workspace-write with a
non-Codex fallback is also refused, and the refusal names --reviewer-sandbox. The same refusal
applies to a continuation only after that stored refusal. A reviewer CLI or model change without
that stored refusal is refused with exit 1. A none mode is cleared on the allowed switch. The shared
checks of docs/reference/batch.md can stop each batch launch, relaunch, and continuation that this
help describes. A loop's final attempt can end aborted, with a reviewer turn as its last
child turn. When that turn holds "refusal": "provider-safety", live settlement of the proven abort
can select one relaunch. The relaunch uses a set fallback reviewer, for the same task, on the same
work tree and branch. It goes through the normal reconcile and resume path. A second refusal,
another abort, or no fallback keeps the failed loop. An accounted final abort on a worker turn
with refusedModel records the configured transcript worker model as refused, with null for the CLI
default. It can select a usable --fallback-worker-model for a continuation on the
same transcript, work tree, branch, and pull request. That continuation keeps any uncommitted edits
of the refused turn. A main work tree change in that result takes the owner
stop first. After a resume, the loop can use the fallback model, or fail naming the refused model.
An accounted final aborted attempt ending on a worker turn with transient no-route can select a
usable fallback too. A main work tree change keeps the owner stop first. An unusable fallback at
the final read starts nothing. It records no refused model. A worker turn with quotaResetAt
records the model and reset time apart from refused models. That loop can select a usable
fallback, or stop needs-owner with reason worker-rate-limited. A main work tree change takes the
owner stop first.
A fresh queued item uses a usable fallback while its
primary model is refused or rate limited. With a rate-limited primary and no usable fallback, it
starts on the primary, and its own stop follows the owner rule. A refused primary with no usable
fallback skips the item, also when it is rate limited. A malformed manifest entry is
ignored with a warning. Only an item with no earlier
attempt starts with the fallback after that refusal, or is skipped when the selected model is
refused. A started loop changes only after its own refusal, no-route, or rate-limit abort, or
when its running child switches after repeated worker timeouts. The setting and
refused models survive batch resume. The child also switches the worker model, with a new worker
session, after two worker turns in a row end by --timeout when a usable fallback is passed; a
timeout records no refused model and changes no other loop. The batch prints one progress line
naming the loop and the count for each count of two or more, and sends one desktop notification
per streak at count 2. For a refusal, a missing or refused fallback keeps the failed result and names
the refused model. Fresh queued items that run a worker end skipped naming the unavailable model.
No worker model refusal skips a review-only item. A continued run keeps the reviewer CLI, model,
and effort exactly.
The exception is a stored reviewer refusal, when the reviewer CLI or model can change with its
effort. A latest worker turn that was refused, had transient no-route, or had quotaResetAt lets the
worker model change with the same CLI and effort. A manual --continue-from takes a new worker model
when the latest worker turn was refused. The same applies after a transient no-route or quotaResetAt
worker turn, with the same worker CLI and effort. Each starts a new session. An effort-only change
stays refused. The change is recorded in modelChanges and a reviewer
CLI change in cliChanges.

--worker-no-shell denies the process-launch tools of every worker turn of each item that runs a
worker, through the worker CLI's own flag or config. It is accepted for --worker claude, copilot, and
opencode, and refused before any state write for codex, agy, muse, and any other worker CLI. A review-only
item runs no worker turn, so its child receives no flag. The batch settings store the policy, and
batch resume keeps the stored value; a resume takes no settings flag.

--worker-no-browser denies the browser access of every worker turn of each item that runs a worker,
through the worker CLI's own flag or config. It is accepted for --worker claude, copilot, and
opencode, and refused before any state write for codex, agy, muse, and any other worker CLI. A review-only
item runs no worker turn, so its child receives no flag. The batch settings store the policy, and
batch resume keeps the stored value; a resume takes no settings flag.

--isolate-roles <list> denies MCP servers, skills, and slash commands on each named Claude role turn.
A named orchestrator or reviewer keeps only Bash, Read, Grep, and Glob, and on Windows also
PowerShell. A named worker keeps every built-in tool, and CLAUDE.md files still load. The list names
orchestrator, worker, and reviewer, and each named role must run the claude CLI. A named role on muse is refused, because no isolation form for Muse Code is verified (ADR 0400). A named reviewer with
an unverified --fallback-reviewer CLI is refused at start. The batch stores the list and passes it to
every child in every mode, including resume.

--no-copy-local-files turns off the copy of untracked local files into the work tree of each item,
in every mode. The batch settings store the value, and batch resume keeps it; a state without the
setting reads as copy on.

--context-limit-tokens <n|off> sets the context limit of every role of every loop: 100000 or more,
or off. Each loop defaults to 200000. A named value reaches each loop, and batch resume keeps it.
It works through the compaction setting of each CLI, so it has no effect when that compaction is off.
Copilot CLI, Antigravity, and Muse Code are not covered, and the start warns once.

--trial-merge trial-merges each overlap group on the base in a detached work tree.
--trial-merge-all instead trial-merges every succeeded loop pull request head as one group in
loop order, whether or not the paths overlap; the overlap report is still stored. Passing both
flags means --trial-merge-all. The step runs --setup-cmd and --test-cmd when every merge is
clean, and pushes nothing. It is off by default, and batch status shows the stored result. With
no --test-cmd, no setup runs and tests are skipped. When no trial merge result is recorded, the
summary holds trialMergeNotRun with the reason, and batch status shows it for a stored batch.
An interrupted resume can omit it.

\`batch status\` prints one-line JSON without task text by default. It omits \`items\`, \`task\`,
\`taskText\`, \`taskOverride\`, \`text\`, and \`settings.taskTemplate\`, and keeps \`taskSource\`.
--full prints the full indented JSON, with \`items\`, task text, and whole path lists, for both
status forms. With no id, \`batch status\` prints one entry per batch with \`id\`, \`status\`,
\`createdAt\`, and loop status counts. A compact path list keeps its first 20 entries and adds
\`pathsTotal\`, \`conflictsTotal\`, or
\`overlappingPathsTotal\`. The final \`batch start\` and \`batch resume\` summaries use the
compact loop entry and omit task text.

\`batch stop\` stops one item of a running batch, leaves every other loop running, and keeps the
stopped loop's work tree, branch, and pull request. --item is the identity that \`batch status\`
shows: an issue number, pr-<n>, or task-<id>. The default --keep-claim keeps the local claim;
--release-claim releases it, and the two flags cannot be combined. On a loop that already ended as
\`stopped\`, --release-claim releases only its kept claim, changes only claimState, creates no
request, and keeps the stored reason; --reason does not change it, and the JSON output reports the
stored reason. On such a loop, --release-claim exits 2 and writes nothing when a live supervisor
holds the batch, a malformed control request is present (the message names the read problem and
path), the claim of this batch has a live owner, or the claim is unparseable. A claim of another
batch counts as no claim of this batch and stays untouched, live or dead. A valid leftover
control request is consumed after the release and never changes its outcome. A repeated release
exits 0 and writes nothing, or removes only a leftover valid request. Another ended status, or
\`stopped\` without --release-claim, exits 2. The default reason is "stopped by owner". A queued,
waiting, or paused loop is marked stopped before it launches.
\`batch set-task\` replaces the task text of a queued, waiting, paused, or running item. --task and
--task-file are mutually exclusive, and a missing or blank text is refused. A running loop's child
is stopped alone, and the loop returns to the queue with the new text and its remaining steps. The
replacement is stored in the batch state, so \`batch resume\` uses it instead of the start text,
and \`batch status\` shows its source.

\`batch remove\` deletes the store of a \`completed\` or \`failed\` batch only after every loop is terminal,
no decision is pending, no live claim of this batch holds an item, no reclaimable stale claim of
this batch remains, no live supervisor or lock holds the batch, and the batch work-tree root is
gone. A dead claim of this batch keeps the store for a \`failed\` loop, or for a \`stopped\` loop
until \`agent-loop batch stop --batch <id> --item <item> --release-claim\` releases it. Any other
state keeps the store and names the reason. It deletes no claim and follows no link or junction.

A needs-owner loop becomes a pending decision and releases its slot. \`batch status\` shows
the options and the recommendation. \`batch answer\` binds one listed option to one decision.
A loop whose headless run exits 4 becomes \`needs-owner\` with reason \`pr-head-unresolved\`.
Its status names the pull request and the next action. A loop whose last worker turn reported a
changed main work tree can become \`needs-owner\` with reason \`main-work-tree-changed\`. That
needs a clean work tree and a pushed branch. A \`resume\` answer selects a continuation of the same
transcript, which a later check can still stop. That continuation can use the fallback worker model
after a model refusal.

\`batch status\` also reads the base advance of each loop that holds an open pull request.
It reads the pull request through the REST pulls endpoint on the batch repository host.
An advanced base reports baseAdvanced with from, to, and overlappingPaths, and a shared path
marks the loop needsCombinedValidation. A failed read reports baseAdvanceError for that loop
only, and the other loops and fields still print.

The audit runs two or more read-only reviewers on one revision, then one consolidation
worker. It then creates one issue per finding that no open or closed issue covers.
Audit settings: --base, --work-tree-root, --setup-cmd, --setup-timeout, --timeout,
--reviewer-sandbox, --reviewer-workspace-write, --reviewer-model and --reviewer-effort
after each --reviewer, --worker-model and --worker-effort, and --focus <text> or
--focus-file <path>. The two focus flags are mutually exclusive, and an empty focus is
refused.

Exit codes: 0 every item succeeded, was skipped, or was stopped by its owner, or the audit
created its issue set. 1 a
loop failed, the batch waits on an owner decision or merge, the queue paused, or an audit
paused. 2 a refused setting or a refusal before any state write. 130 SIGINT, or on Windows
Ctrl+Break, or a console close unless Windows ends the runtime first.
`.trim();

const AUDIT_USAGE = `
Usage:

  agent-loop batch audit start --repo <dir> --reviewer <cli> --reviewer <cli> \\
    --worker <cli> [--reviewer-model <model>] [--reviewer-effort <effort>] \\
    [--worker-model <model>] [--worker-effort <effort>] \\
    [--focus <text> | --focus-file <path>] \\
    [--base <branch>] [--work-tree-root <dir>] [--setup-cmd <command>] \\
    [--setup-timeout <seconds>] [--timeout <seconds>] [--reviewer-sandbox <mode>] \\
    [--reviewer-workspace-write]

  agent-loop batch audit status [--audit <id>]
  agent-loop batch audit resume --audit <id>
  agent-loop batch audit approve --audit <id>
  agent-loop batch audit remove --audit <id>

Two or more reviewers audit one frozen revision in one read-only work tree. After every
requested audit succeeds, or after the owner approves the partial results with approve,
one worker consolidates the findings against the open and closed issues and the runtime
creates one issue per finding that no issue covers. A failed audit creates no issue until
a retry succeeds or the owner approves the partial results. The created issue set is frozen.
--focus <text> or --focus-file <path> sets the only goal of each reviewer; the two are
mutually exclusive, and an empty focus is refused. Without a focus, reviewers report any
item someone can act on, defects included. A resume or approve reuses the stored focus,
and status shows it.

remove deletes the work tree and store of a finished audit with a frozen issue set. A
paused, needs-owner, or interrupted audit, and one whose issue write is unreconciled,
keeps both.

Exit codes: 0 the issue set is created or the audit is removed. 1 the audit paused or remove
kept it. 2 a refused setting or a refusal before any state write. 130 SIGINT, or on Windows
Ctrl+Break, or a console close unless Windows ends the runtime first.
`.trim();

// The readers scan by hand rather than through `walkFlags`: `--help` wins over every later flag, and
// a value flag accepts a dash argument, which are the orders that `batch status` and `batch answer`
// document.
function readIdFlag(argv, name, { allowFull = false } = {}) {
  let id = null;
  let full = false;
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    if (allowFull && raw === "--full") {
      full = true;
      continue;
    }
    if (flag === name) {
      const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
      if (!value) throw usage(`Missing value for ${name}.`);
      id = value;
      continue;
    }
    if (flag === "--help" || flag === "-h") return { help: true, id, full };
    throw usage(`Unknown argument: ${raw}`);
  }
  return { help: false, id, full };
}

function readAnswerArgs(argv) {
  const values = { batch: null, decision: null, option: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    if (flag === "--help" || flag === "-h") {
      values.help = true;
      continue;
    }
    const key = { "--batch": "batch", "--decision": "decision", "--option": "option" }[flag];
    if (key === undefined) {
      throw usage(`Unknown argument: ${raw}`);
    }
    const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
    if (!value) throw usage(`Missing value for ${flag}.`);
    values[key] = value;
  }
  return values;
}

// The `--item` value of a stop or set-task command, as the identity `batch status` shows.
function parseItemArg(value) {
  if (/^[0-9]+$/.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number >= 1) return number;
  }
  if (isItemId(value)) return value;
  throw usage(`--item must be a batch item id such as 12, pr-7, or task-setup, got: ${value}`);
}

function readStopArgs(argv) {
  const values = { batch: null, item: null, reason: null, keepClaim: null, help: false };
  let keepSeen = false;
  let releaseSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    if (flag === "--help" || flag === "-h") {
      values.help = true;
      continue;
    }
    if (flag === "--keep-claim" || flag === "--release-claim") {
      if (eq !== -1) throw usage(`${flag} does not take a value.`);
      if (flag === "--keep-claim") keepSeen = true;
      else releaseSeen = true;
      continue;
    }
    const key = { "--batch": "batch", "--item": "item", "--reason": "reason" }[flag];
    if (key === undefined) throw usage(`Unknown argument: ${raw}`);
    const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
    if (!value) throw usage(`Missing value for ${flag}.`);
    values[key] = value;
  }
  if (values.help) return values;
  if (keepSeen && releaseSeen) {
    throw usage("--keep-claim and --release-claim cannot be combined.");
  }
  values.keepClaim = releaseSeen ? false : true;
  return values;
}

function readSetTaskArgs(argv) {
  const values = { batch: null, item: null, task: null, taskFile: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    if (flag === "--help" || flag === "-h") {
      values.help = true;
      continue;
    }
    const key = {
      "--batch": "batch",
      "--item": "item",
      "--task": "task",
      "--task-file": "taskFile",
    }[flag];
    if (key === undefined) throw usage(`Unknown argument: ${raw}`);
    const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
    if (!value) throw usage(`Missing value for ${flag}.`);
    values[key] = value;
  }
  if (values.help) return values;
  if (values.task !== null && values.taskFile !== null) {
    throw usage("--task and --task-file cannot be combined.");
  }
  if (values.task === null && values.taskFile === null) {
    throw usage("Missing required --task or --task-file.");
  }
  if (values.task !== null && values.task.trim() === "") {
    throw usage("The replaced task text is blank.");
  }
  return values;
}

// The stored loop of one control command, created as queued when no checkpoint exists yet.
async function controlLoop({ runsRoot, manifest, item }) {
  const paths = batchPaths(runsRoot);
  const loop = await readLoop(runsRoot, manifest.id, item);
  if (loop !== null) return loop;
  const entry = (manifest.items ?? []).find((current) => current.key === item);
  if (entry === undefined) return null;
  return queuedLoop(paths, manifest.id, entry, manifest.settings?.maxSteps ?? 0);
}

async function readControlTarget({ runsRoot, batchId, item, allowStoppedRelease = false }) {
  if (batchId === null) throw usage("Missing required --batch.");
  if (item === null) throw usage("Missing required --item.");
  const manifest = await readManifest(runsRoot, batchId);
  if (manifest === null) throw usage(`No batch ${batchId}.`);
  const key = parseItemArg(item);
  if (!manifest.issues.includes(key)) {
    throw usage(`No item ${item} in batch ${batchId}.`);
  }
  const loop = await controlLoop({ runsRoot, manifest, item: key });
  if (loop === null) throw usage(`No loop for item ${item} in batch ${batchId}.`);
  if (CONTROL_TERMINAL.has(loop.status)) {
    if (!(allowStoppedRelease && loop.status === "stopped")) {
      throw usage(`Item ${item} already ended as ${loop.status}.`);
    }
  }
  return { manifest, item: key, loop };
}

// Applies a control request directly only when no supervisor lease and no live child exist. The
// short control gate closes the race with a supervisor that is starting. A live batch owns every
// checkpoint and claim transition, so its command leaves the request for the supervisor.
async function applyControlOffline({ runsRoot, manifest, item, request }) {
  const paths = batchPaths(runsRoot);
  return withControlGate({ paths, batchId: manifest.id }, async () => {
    if (await supervisorLive({ paths, batchId: manifest.id })) return false;
    const current = await controlLoop({ runsRoot, manifest, item });
    if (current === null) {
      await removeControlRequest({ paths, batchId: manifest.id, item });
      throw usage(`No loop for item ${item} in batch ${manifest.id}.`);
    }
    if (CONTROL_TERMINAL.has(current.status)) {
      await removeControlRequest({ paths, batchId: manifest.id, item });
      throw usage(`Item ${item} already ended as ${current.status}.`);
    }
    const liveChild =
      current.pid != null && (await ownerAlive({ pid: current.pid, startTime: current.startTime }));
    if (liveChild) return false;
    if (request.kind === "stop") {
      await applyStopControl({ runsRoot, manifest, item, request, initial: current });
    } else {
      await applyTaskControl({
        runsRoot,
        manifest,
        item,
        request,
        initial: current,
        relaunch: current.status === "running",
      });
    }
    await removeControlRequest({ paths, batchId: manifest.id, item });
    return true;
  });
}

// Can release only the kept claim of an already stopped loop. A live batch owns every transition,
// so a live supervisor lease refuses. The path creates no control request, never recreates a
// removed store, and re-reads the checkpoint and claim inside the gate. A store removed before the
// gate maps the gate's missing-parent error to the unknown-batch usage error.
async function releaseStoppedClaim({ runsRoot, manifest, item, deps = {} }) {
  const paths = batchPaths(runsRoot);
  await deps.beforeReleaseGate?.();
  const gate = deps.withControlGate ?? withControlGate;
  let entered = false;
  let reason;
  try {
    reason = await gate(
      { paths, batchId: manifest.id },
      async () => {
        entered = true;
        if (await supervisorLive({ paths, batchId: manifest.id })) {
          throw usage(`A live supervisor holds batch ${manifest.id}.`);
        }
        const current = await readLoop(runsRoot, manifest.id, item);
        if (current === null) {
          throw usage(`No loop for item ${item} in batch ${manifest.id}.`);
        }
        if (current.status !== "stopped") {
          throw usage(`Item ${item} is ${current.status}, not stopped.`);
        }
        const pending = await readControlRequest({ paths, batchId: manifest.id, item });
        if (pending !== null && !pending.ok) {
          const requestFile = paths.control(manifest.id, item);
          throw usage(
            `The control request of item ${item} cannot be read (${requestFile}): ${pending.reason}`,
          );
        }
        const claim = await readClaim(runsRoot, manifest.repoKey, item);
        if (claim.exists) {
          if (!claim.parsed) {
            throw usage(`The claim of item ${item} is unparseable.`);
          }
          if (claim.record.batchId === manifest.id) {
            if (claim.live) {
              throw usage(`Item ${item} holds a live claim.`);
            }
            const removed = await removeClaimText(
              paths.claim(manifest.repoKey, item),
              claim.text,
              item,
            );
            if (!removed) {
              throw usage(`The claim of item ${item} was not released.`);
            }
          }
          // A claim of another batch proves this batch's claim is gone and is left untouched.
        }
        if (current.claimState !== "released") {
          await updateLoop(
            runsRoot,
            manifest.id,
            item,
            (loop) =>
              loop.claimState === "released" ? undefined : { ...loop, claimState: "released" },
            { createParent: false },
          );
        }
        if (pending !== null) {
          await removeControlRequest({ paths, batchId: manifest.id, item });
        }
        return current.reason ?? null;
      },
      { createParent: false },
    );
  } catch (err) {
    if (!entered && (err?.code === "ENOENT" || err?.lockParentMissing)) {
      let manifestGone = false;
      try {
        manifestGone = (await readManifest(runsRoot, manifest.id)) === null;
      } catch {
        manifestGone = false;
      }
      if (manifestGone) throw usage(`No batch ${manifest.id}.`);
    }
    throw err;
  }
  console.log(
    JSON.stringify(
      {
        batchId: manifest.id,
        item,
        kind: "stop",
        status: "stopped",
        reason,
        claimState: "released",
      },
      null,
      2,
    ),
  );
}

async function runStopCommand(argv, runsRoot, deps = {}) {
  const values = readStopArgs(argv);
  if (values.help) {
    console.log(BATCH_USAGE);
    return 0;
  }
  const releaseClaim = !values.keepClaim;
  const { manifest, item, loop } = await readControlTarget({
    runsRoot,
    batchId: values.batch,
    item: values.item,
    allowStoppedRelease: releaseClaim,
  });
  if (releaseClaim && loop.status === "stopped") {
    await releaseStoppedClaim({ runsRoot, manifest, item, deps });
    return 0;
  }
  const request = {
    kind: "stop",
    batchId: manifest.id,
    item,
    reason: values.reason,
    keepClaim: values.keepClaim,
    createdAt: new Date().toISOString(),
  };
  const created = await createControlRequest({
    paths: batchPaths(runsRoot),
    batchId: manifest.id,
    record: request,
  });
  if (!created.created) throw usage(created.reason);
  const applied = await applyControlOffline({ runsRoot, manifest, item, request });
  console.log(
    JSON.stringify(
      {
        batchId: manifest.id,
        item,
        kind: "stop",
        status: applied ? "stopped" : "requested",
        reason: request.reason ?? STOP_REASON,
        claimState: request.keepClaim ? "kept" : "released",
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runSetTaskCommand(argv, runsRoot) {
  const values = readSetTaskArgs(argv);
  if (values.help) {
    console.log(BATCH_USAGE);
    return 0;
  }
  const { manifest, item, loop } = await readControlTarget({
    runsRoot,
    batchId: values.batch,
    item: values.item,
  });
  let text = values.task;
  let source;
  if (values.taskFile !== null) {
    try {
      text = await readFile(values.taskFile, "utf8");
    } catch (err) {
      throw usage(`The task file is unreadable: ${err.message}`);
    }
    source = { kind: "file", name: basename(values.taskFile), at: new Date().toISOString() };
  } else {
    source = { kind: "inline", name: null, at: new Date().toISOString() };
  }
  if (typeof text !== "string" || text.trim() === "") {
    throw usage("The replaced task text is blank.");
  }
  assertOperatorSize(values.taskFile !== null ? "--task-file" : "--task", text, usage);
  const request = {
    kind: "set-task",
    batchId: manifest.id,
    item,
    task: text,
    source,
    createdAt: new Date().toISOString(),
  };
  const created = await createControlRequest({
    paths: batchPaths(runsRoot),
    batchId: manifest.id,
    record: request,
  });
  if (!created.created) throw usage(created.reason);
  const applied = await applyControlOffline({ runsRoot, manifest, item, request });
  console.log(
    JSON.stringify(
      {
        batchId: manifest.id,
        item,
        kind: "set-task",
        status: applied ? (loop.status === "running" ? "queued" : loop.status) : "requested",
        taskSource: source,
      },
      null,
      2,
    ),
  );
  return 0;
}
const readBatchFlag = (argv) => readIdFlag(argv, "--batch");
const readStatusFlag = (argv) => readIdFlag(argv, "--batch", { allowFull: true });

/**
 * The stored settings that a `batch resume` rebuilds from its manifest. A state written before a
 * setting existed reads the value that setting had then, so a batch started before
 * `--worker-no-shell` or `--worker-no-browser` reads as off (ADR 0247, ADR 0249). A state without
 * `noCopyLocalFiles` reads as copy on (ADR 0332).
 */
export function storedBatchSettings(manifest) {
  const settings = manifest.settings ?? {};
  return {
    loops: settings.loops,
    maxSteps: settings.maxSteps,
    taskTemplate: settings.taskTemplate,
    requireSpecification: settings.requireSpecification === true,
    trialMerge: settings.trialMerge === true,
    trialMergeAll: settings.trialMergeAll === true,
    setupCmd: settings.setupCmd ?? null,
    setupTimeout: settings.setupTimeout,
    testCmd: settings.testCmd ?? null,
    testCmdTimeout: settings.testCmdTimeout ?? null,
    timeout: settings.timeout,
    reviewerSandbox: settings.reviewerSandbox ?? null,
    reportFormat: settings.reportFormat ?? "json",
    workerNoShell: settings.workerNoShell === true,
    workerNoBrowser: settings.workerNoBrowser === true,
    isolateRoles: normalizeStoredIsolateRoles(settings.isolateRoles),
    noCopyLocalFiles: settings.noCopyLocalFiles === true,
    fallbackWorkerModel: settings.fallbackWorkerModel ?? null,
    contextLimitTokens: storedContextLimitTokens(settings.contextLimitTokens),
  };
}

// Absent means that the start named no flag. A damaged value stops the resume before any loop.
function storedContextLimitTokens(value) {
  if (value === undefined) return null;
  return value === "off"
    ? value
    : readContextLimit(typeof value === "number" ? String(value) : JSON.stringify(value), usage);
}

/**
 * Runs one stored batch again from its manifest. The `batch resume` command and a test take this
 * entry, so both run the same steps in the same order: the manifest read and the stored-settings
 * preparation, then the runs-root guard, then the sleep helper, then the launch. A preparation
 * that fails therefore refuses before the helper and any child (ADR 0247).
 * @param {{ runsRoot: string, id: string, deps?: object, gh?: Function, holdSleep?: boolean }} options
 * @returns {Promise<{ exitCode: number, summary: object }>}
 */
export async function resumeBatch({ runsRoot, id, deps = {}, gh = runGh, holdSleep = false }) {
  const manifest = await readManifest(runsRoot, id);
  if (manifest === null) {
    throw usage(`No batch ${id}.`);
  }
  const prepared = await preparedForResume(manifest);
  prepared.resume = true;
  await refuseRootInGitWorkTree(runsRoot, "runs root");
  if (holdSleep) holdSleepAssertion();
  return runBatch({ prepared, runsRoot, gh, deps });
}

async function preparedForResume(manifest) {
  const settings = manifest.settings ?? {};
  const roles = settings.roles ?? {};
  return prepareBatch(
    {
      id: manifest.id,
      repo: manifest.repo,
      issues: manifest.issues,
      items: Array.isArray(manifest.items) ? manifest.items : null,
      base: manifest.base,
      workTreeRoot: manifest.workTreeRoot,
      ...storedBatchSettings(manifest),
      orchestrator: roles.orchestrator?.kind ?? null,
      worker: roles.worker?.kind ?? null,
      reviewer: roles.reviewer?.kind ?? null,
      orchestratorModel: roles.orchestrator?.model ?? null,
      workerModel: roles.worker?.model ?? null,
      reviewerModel: roles.reviewer?.model ?? null,
      orchestratorEffort: roles.orchestrator?.effort ?? null,
      workerEffort: roles.worker?.effort ?? null,
      reviewerEffort: roles.reviewer?.effort ?? null,
      fallbackReviewer: settings.fallbackReviewer?.kind ?? null,
      fallbackReviewerModel: settings.fallbackReviewer?.model ?? null,
      fallbackReviewerEffort: settings.fallbackReviewer?.effort ?? null,
      fallbackWorkerModel: settings.fallbackWorkerModel ?? null,
    },
    { gh: runGh },
  );
}

function preparedFromAudit(state, mode) {
  return {
    id: state.id,
    repo: state.repo,
    repoKey: state.repoKey,
    base: state.base,
    revision: state.revision,
    workTreeRoot: state.workTreeRoot,
    focus: state.focus ?? null,
    reviewers: state.settings?.reviewers ?? [],
    worker: state.settings?.worker ?? { kind: null, model: null, effort: null },
    timeout: state.settings?.timeout ?? null,
    reviewerSandbox: state.settings?.reviewerSandbox ?? null,
    setupCmd: state.settings?.setupCmd ?? null,
    setupTimeout: state.settings?.setupTimeout,
    mode,
  };
}

async function runAuditCommand({ prepared, runsRoot, deps }) {
  const controller = new AbortController();
  // On Windows, Ctrl+Break cancels the audit and a console close forces its exit (ADR 0366).
  const removeSigIntListener = cancelOnSigInt(controller, {
    consoleEvents: true,
    platform: deps.platform,
  });
  try {
    const { exitCode, summary } = await runAudit({
      prepared,
      runsRoot,
      gh: runGh,
      signal: controller.signal,
    });
    console.log(JSON.stringify(summary, null, 2));
    return exitCode;
  } finally {
    removeSigIntListener();
  }
}

/** The `--audit` value of one subcommand, with the usage text printed when help was asked. */
function readAuditFlag(argv) {
  const values = readIdFlag(argv.slice(1), "--audit");
  if (values.help) console.log(AUDIT_USAGE);
  return values;
}

/** The stored audit that a resume, approve, or remove names, after the runs-root refusal. */
async function storedAudit(argv, runsRoot) {
  const { help, id } = readAuditFlag(argv);
  if (help) return { help: true };
  if (id === null) {
    throw usage("Missing required --audit.");
  }
  const state = await readAudit(runsRoot, id);
  if (state === null) {
    throw usage(`No audit ${id}.`);
  }
  await refuseRootInGitWorkTree(runsRoot, "runs root");
  return { help: false, id, state };
}

async function runAuditMain(argv, runsRoot, deps) {
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(AUDIT_USAGE);
    return 0;
  }
  if (command === "status") {
    const { help, id } = readAuditFlag(argv);
    if (help) {
      return 0;
    }
    if (id === null) {
      console.log(JSON.stringify(await listAuditStatus(runsRoot), null, 2));
      return 0;
    }
    console.log(JSON.stringify(await readAuditStatus({ runsRoot, id }), null, 2));
    return 0;
  }
  if (command === "start") {
    const options = parseAuditArgs(argv.slice(1));
    if (options.help) {
      console.log(AUDIT_USAGE);
      return 0;
    }
    const id = newAuditId();
    const prepared = await prepareAudit({ ...options, id });
    prepared.mode = "start";
    await refuseRootInGitWorkTree(runsRoot, "runs root");
    return runAuditCommand({ prepared, runsRoot, deps });
  }
  if (command === "resume" || command === "approve") {
    const { help, state } = await storedAudit(argv, runsRoot);
    if (help) {
      return 0;
    }
    return runAuditCommand({ prepared: preparedFromAudit(state, command), runsRoot, deps });
  }
  if (command === "remove") {
    const { help, id } = await storedAudit(argv, runsRoot);
    if (help) {
      return 0;
    }
    const { exitCode, summary } = await removeAudit({ runsRoot, id });
    console.log(JSON.stringify(summary, null, 2));
    return exitCode;
  }
  throw usage(`Unknown audit command: ${command}`);
}

/**
 * Runs one `agent-loop batch` command.
 * @param {string[]} argv the words after `batch`
 * @param {{ holdSleep?: boolean }} [options] a real CLI process passes true for start and resume
 * @returns {Promise<number>} the process exit code
 */
export async function runBatchMain(argv, { holdSleep = false, deps = {} } = {}) {
  setLogsToStderr(true);
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(BATCH_USAGE);
    return 0;
  }
  const runsRoot = stateRoot();
  try {
    if (command === "audit") {
      return await runAuditMain(argv.slice(1), runsRoot, deps);
    }
    if (command === "start") {
      const options = parseBatchArgs(argv.slice(1));
      if (options.help) {
        console.log(BATCH_USAGE);
        return 0;
      }
      if (options.fromAudit !== null) {
        options.issues = await readFrozenIssueSet({
          runsRoot,
          id: options.fromAudit,
          repo: options.repo,
        });
      }
      const id = newBatchId();
      const prepared = await prepareBatch({ ...options, id }, { gh: runGh });
      await refuseRootInGitWorkTree(runsRoot, "runs root");
      if (holdSleep) holdSleepAssertion();
      const { exitCode, summary } = await runBatch({
        prepared,
        runsRoot,
        gh: runGh,
      });
      console.log(JSON.stringify(compactSummary(summary), null, 2));
      return exitCode;
    }
    if (command === "status") {
      const { help, id, full } = readStatusFlag(argv.slice(1));
      if (help) {
        console.log(BATCH_USAGE);
        return 0;
      }
      if (id === null) {
        const value = full ? await listBatches(runsRoot) : await listBatchStatuses(runsRoot);
        console.log(JSON.stringify(value, null, full ? 2 : undefined));
        return 0;
      }
      const view = await readBatchStatus({ runsRoot, id, gh: runGh });
      console.log(
        JSON.stringify(full ? view : compactBatchStatus(view), null, full ? 2 : undefined),
      );
      return 0;
    }
    if (command === "answer") {
      const values = readAnswerArgs(argv.slice(1));
      if (values.help) {
        console.log(BATCH_USAGE);
        return 0;
      }
      if (values.batch === null) throw usage("Missing required --batch.");
      if (values.decision === null) {
        throw usage("Missing required --decision.");
      }
      if (values.option === null) {
        throw usage("Missing required --option.");
      }
      const result = await answerDecision({
        runsRoot,
        batchId: values.batch,
        decisionId: values.decision,
        option: values.option,
      });
      if (!result.ok) {
        logError(result.reason);
        return result.usage ? 2 : 1;
      }
      console.log(
        JSON.stringify(
          {
            batchId: values.batch,
            decisionId: values.decision,
            option: values.option,
            status: "answered",
          },
          null,
          2,
        ),
      );
      return 0;
    }
    if (command === "stop") {
      return await runStopCommand(argv.slice(1), runsRoot, deps);
    }
    if (command === "set-task") {
      return await runSetTaskCommand(argv.slice(1), runsRoot);
    }
    if (command === "remove") {
      const { help, id } = readBatchFlag(argv.slice(1));
      if (help) {
        console.log(BATCH_USAGE);
        return 0;
      }
      if (id === null) throw usage("Missing required --batch.");
      const { exitCode, summary } = await removeBatch({ runsRoot, id });
      console.log(JSON.stringify(summary, null, 2));
      return exitCode;
    }
    if (command === "resume") {
      const { help, id } = readBatchFlag(argv.slice(1));
      if (help) {
        console.log(BATCH_USAGE);
        return 0;
      }
      if (id === null) {
        throw usage("Missing required --batch.");
      }
      const { exitCode, summary } = await resumeBatch({ runsRoot, id, holdSleep });
      console.log(JSON.stringify(compactSummary(summary), null, 2));
      return exitCode;
    }
    throw usage(`Unknown batch command: ${command}`);
  } catch (err) {
    if (err?.usage) {
      logError(err.message);
      return 2;
    }
    logError(err?.message ?? String(err));
    return 1;
  }
}
