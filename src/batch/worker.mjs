// The headless worker side of a batch: the child argv, the setup command, and the child process.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { normalizeAgent, sameModel } from "../lib/agent-kinds.mjs";
import { appendAdrRule } from "./adr-numbers.mjs";
import { renderTask, DEFAULT_TASK_TEMPLATE, DEFAULT_PR_TASK_TEMPLATE } from "./args.mjs";
import { CONTEXT_LIMIT_FLAG } from "../lib/context-limit.mjs";
import { endSubprocessTree, killTreeOnExit } from "../lib/exec-tree.mjs";
import { processStartTime } from "../lib/process-identity.mjs";
import { execBounded } from "../lib/exec.mjs";
import { RULESETS_UNREADABLE_CODE, unreadableGateReason } from "../lib/checks/ci-gate.mjs";
import { runnableEntry } from "../lib/entrypoint.mjs";
import { logWarn } from "../lib/log.mjs";
import { redactAndClean } from "../lib/redact.mjs";
import { TAIL_CHARS } from "../lib/test-cmd.mjs";
import { NO_SYSTEM_SHELL, startUserCommand } from "../lib/user-command.mjs";

/**
 * The worker model and any overridden reviewer selection configured in one transcript. A reviewer
 * selection equal to the batch primary is omitted so the launch does not mark a fallback reviewer.
 */
export function selectionFromTranscriptData(data, prepared) {
  const workerRole = data?.roles?.worker;
  const workerModel = typeof workerRole?.model === "string" ? workerRole.model : null;
  const reviewerRole = data?.roles?.reviewer;
  if (typeof reviewerRole?.kind !== "string") return { workerModel };
  const selection = {
    kind: reviewerRole.kind,
    model: typeof reviewerRole.model === "string" ? reviewerRole.model : null,
    effort: typeof reviewerRole.effort === "string" ? reviewerRole.effort : null,
  };
  const primary = prepared.roles.reviewer;
  const same =
    normalizeAgent(primary.kind) === normalizeAgent(selection.kind) &&
    (primary.model ?? null) === selection.model &&
    (primary.effort ?? null) === selection.effort;
  return same ? { workerModel } : { workerModel, reviewer: selection };
}

/** The PR that a child declares, or null. A resumed loop carries the PR that the batch recorded. */
export function childPr({ loop, resume }) {
  const kind = loop.kind ?? "issue";
  return resume.pr ?? (kind === "pr" ? loop.pr : null) ?? null;
}

/**
 * The PR that the child compares at finish instead of declaring, or null. A child declares no PR
 * when the gate read returns `rulesets-unreadable`, because its gate refuses every finish. Only
 * that structured reason selects the fallback.
 */
export async function compareHeadFallback({ pr, mode, cwd, gh }) {
  if (pr === null || mode === "review-only") return null;
  const refused = await unreadableGateReason({ pr, cwd, gh });
  if (refused?.code !== RULESETS_UNREADABLE_CODE) return null;
  logWarn(
    `the rulesets of PR ${pr} cannot be read, so the child compares the PR head at finish instead of declaring it`,
  );
  return pr;
}

/** Task text up to this many UTF-8 bytes travels as one --task argument. */
export const TASK_ARGUMENT_FILE_BYTES = 8_192;

/** The argv of one headless run. No shell shim, and the child receives only explicit flags. */
export function childArguments({
  prepared,
  loop,
  workTree,
  transcript,
  maxSteps,
  resume,
  compareHead = null,
  workerModel = undefined,
  reviewerSelection = null,
  fallbackWorkerModelRefused = false,
  fallbackWorkerModelUsable = undefined,
  taskFile = null,
}) {
  const kind = loop.kind ?? "issue";
  const mode = loop.mode ?? "work-first";
  // A fallback relaunch replaces only the reviewer or worker model; the other roles stay as
  // configured.
  const reviewer =
    reviewerSelection ??
    resume.reviewer ??
    (loop.fallbackUsed === true ? loop.fallbackReviewer : null) ??
    prepared.roles.reviewer;
  const reviewerReplaced =
    reviewerSelection !== null || resume.reviewer !== undefined || loop.fallbackUsed === true;
  const effectiveWorkerModel =
    workerModel === undefined ? prepared.roles.worker.model : workerModel;
  let taskArgs = ["--task", loop.task];
  if (
    typeof loop.task === "string" &&
    Buffer.byteLength(loop.task, "utf8") > TASK_ARGUMENT_FILE_BYTES
  ) {
    if (taskFile === null) {
      throw new Error("A task longer than 8,192 bytes requires a task file path.");
    }
    taskArgs = ["--task-file", resolve(taskFile)];
  }
  const args = [
    "--orchestrator",
    prepared.roles.orchestrator.kind,
    "--worker",
    prepared.roles.worker.kind,
    "--reviewer",
    reviewer.kind,
    "--cwd",
    workTree,
    ...taskArgs,
    "--max-steps",
    String(maxSteps),
    "--transcript",
    transcript,
  ];
  if (kind === "pr" || mode !== "work-first") args.push("--mode", mode);
  if (mode !== "review-only") args.push("--require-accept");
  for (const role of ["orchestrator", "worker"]) {
    const { effort } = prepared.roles[role];
    const model = role === "worker" ? effectiveWorkerModel : prepared.roles[role].model;
    if (model) args.push(`--${role}-model`, model);
    if (effort) args.push(`--${role}-effort`, effort);
  }
  if (reviewer.model) args.push("--reviewer-model", reviewer.model);
  if (reviewer.effort) args.push("--reviewer-effort", reviewer.effort);
  const fallbackWorkerModel = prepared.fallbackWorkerModel ?? null;
  const fallbackUsable = fallbackWorkerModelUsable ?? !fallbackWorkerModelRefused;
  if (
    mode !== "review-only" &&
    fallbackWorkerModel !== null &&
    fallbackUsable &&
    !sameModel(prepared.roles.worker.kind, fallbackWorkerModel, effectiveWorkerModel)
  ) {
    args.push("--fallback-worker-model", fallbackWorkerModel);
  }
  if (prepared.testCmd) args.push("--test-cmd", prepared.testCmd);
  if (prepared.testCmdTimeout) args.push("--test-cmd-timeout", String(prepared.testCmdTimeout));
  args.push("--timeout", String(prepared.timeout ?? 0));
  // A stored Codex sandbox is not passed to a non-Codex fallback, which would refuse the flag.
  const sandboxForReviewer =
    reviewerReplaced && normalizeAgent(reviewer.kind) !== "codex" ? null : prepared.reviewerSandbox;
  if (sandboxForReviewer) args.push("--reviewer-sandbox", sandboxForReviewer);
  if (prepared.reportFormat) args.push("--report-format", prepared.reportFormat);
  // A review-only item runs no worker turn, so its child receives no denial and the launch stays
  // accepted (ADR 0247, ADR 0249).
  if (mode !== "review-only" && prepared.workerNoShell === true) {
    args.push("--worker-no-shell");
  }
  if (mode !== "review-only" && prepared.workerNoBrowser === true) {
    args.push("--worker-no-browser");
  }
  // Every mode receives the isolation list, because the child names all three role CLIs (ADR 0392).
  if (prepared.isolateRoles?.length > 0) {
    args.push("--isolate-roles", prepared.isolateRoles.join(","));
  }
  // The local file copy is on by default in every mode, so review-only gets the flag too (ADR 0332).
  if (prepared.noCopyLocalFiles === true) args.push("--no-copy-local-files");
  // Only a named value reaches a loop. A default passed as a flag would override an operator
  // variable (ADR 0414).
  if (prepared.contextLimitTokens != null) {
    args.push(CONTEXT_LIMIT_FLAG, String(prepared.contextLimitTokens));
  }
  if (resume.continueFrom) args.push("--continue-from", resume.continueFrom);
  if (
    mode !== "review-only" &&
    typeof resume.workerNote === "string" &&
    resume.workerNote.trim() !== ""
  ) {
    args.push("--worker-note", resume.workerNote);
  }
  const pr = childPr({ loop, resume });
  if (mode !== "review-only" && compareHead !== null) {
    args.push("--compare-head", String(compareHead));
  } else if (mode !== "review-only" && pr !== null) {
    args.push("--pr", String(pr), "--require-ci", String(pr));
  }
  return args;
}

// Read inside `startUserCommand`, which names the system `cmd.exe` in an unset or empty `ComSpec`.
function shellCommand(command, platform) {
  if (platform !== "win32") return { file: "/bin/sh", args: ["-c", command], options: {} };
  const file = process.env.ComSpec;
  const name = win32.basename(file ?? "").toLowerCase();
  // Only cmd.exe takes the text verbatim in one outer quote pair, as with the Node option shell: true.
  // Another ComSpec program keeps the quoting of Node.
  if (name === "cmd.exe" || name === "cmd") {
    return {
      file,
      args: ["/d", "/s", "/c", `"${command}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { file, args: ["/d", "/s", "/c", command], options: {} };
}

/**
 * Runs `--setup-cmd` once in the new work tree through the platform shell, within its bound.
 * Returns `{ ok: true }`, or `{ ok: false, exitCode, timedOut, isCanceled, stderrTail }` with the
 * cause. The tail is redacted and bounded to the captured-output tail of a test command, in UTF-8
 * bytes. A Windows start with no shell to name returns the failure with its message in the tail.
 */
export async function runSetup({ command, workTree, timeoutSeconds, signal = null, deps = {} }) {
  if (signal?.aborted) return setupFailure({ isCanceled: true });
  const run = deps.execBounded ?? execBounded;
  let result;
  // Read when the outcome is fixed, which can be before the settle (ADR 0423).
  let canceled;
  try {
    result = await startUserCommand(() => {
      const { file, args, options } = shellCommand(command, deps.platform ?? process.platform);
      return run(file, args, {
        cwd: workTree,
        timeoutMs: timeoutSeconds * 1000,
        signal,
        windowsEndLabel: "setup command",
        onFixed: () => {
          canceled = signal?.aborted === true;
        },
        platform: deps.platform,
        // Execa strips one final newline by default. A secret value that ends in a newline matches
        // the exact-value redaction (ADR 0017) only verbatim, so it stays until redaction runs.
        stripFinalNewline: false,
        ...options,
      });
    });
  } catch (err) {
    if (err.code !== NO_SYSTEM_SHELL) throw err;
    return setupFailure({ stderr: err.message });
  }
  const ok = result.exitCode === 0 && !result.isCanceled && !result.timedOut && !signal?.aborted;
  if (ok) return { ok: true };
  return setupFailure({
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    timedOut: result.timedOut === true,
    isCanceled: result.isCanceled === true || (canceled ?? signal?.aborted === true),
    stderr: result.stderr,
  });
}

// The leading bits of a UTF-8 continuation byte.
const UTF8_CONTINUATION = 0b10_000_000;

/** `text` cut to at most `maxBytes` UTF-8 bytes, starting on a character boundary. */
function utf8Tail(text, maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0b11_000_000) === UTF8_CONTINUATION) {
    start += 1;
  }
  return bytes.subarray(start).toString("utf8");
}

/**
 * The stored stderr tail. Redaction runs before the cut, because a cut first can leave a suffix of
 * a secret that exact-value redaction no longer finds. The second redaction covers text that the
 * cut joined into a value, and the final cut keeps the byte cap after it.
 */
function setupStderrTail(stderr) {
  if (typeof stderr !== "string" || stderr.trim() === "") return "";
  const redacted = redactAndClean(stderr);
  return utf8Tail(redactAndClean(utf8Tail(redacted, TAIL_CHARS)), TAIL_CHARS);
}

function setupFailure({ exitCode = null, timedOut = false, isCanceled = false, stderr = "" }) {
  return {
    ok: false,
    exitCode,
    timedOut,
    isCanceled,
    stderrTail: setupStderrTail(stderr),
  };
}

/** The short cause of a failed setup command for a progress line: `exit 127`, `timed out`, or `canceled`. */
export function setupFailureLine({ exitCode, timedOut, isCanceled }) {
  if (isCanceled) return "canceled";
  if (timedOut) return "timed out";
  return exitCode === null ? "did not exit" : `exit ${exitCode}`;
}

/** The report error of a failed setup command: its cause, then the redacted stderr tail. */
export function setupFailureText({ exitCode, timedOut, isCanceled, stderrTail }, timeoutSeconds) {
  const heading = isCanceled
    ? "the setup command was canceled"
    : timedOut
      ? typeof timeoutSeconds === "number" && timeoutSeconds > 0
        ? `the setup command timed out after ${timeoutSeconds} seconds`
        : "the setup command timed out"
      : exitCode === null
        ? "the setup command did not exit"
        : `the setup command exited with code ${exitCode}`;
  return [heading, stderrTail].filter(Boolean).join("\n");
}

function cliPath() {
  return runnableEntry(fileURLToPath(new URL("../cli.mjs", import.meta.url)));
}

/** Returns a child that has a process id, and reports one that never started as an error. */
async function startedChild(child) {
  if (child.pid != null) return child;
  const { error } = await child.done;
  child.close?.();
  throw error ?? new Error("the child did not start");
}

/** Writes the per-attempt cancel file that the child observes as its SIGINT cancellation. */
function requestCancel(cancelFile) {
  try {
    mkdirSync(dirname(cancelFile), { recursive: true });
    writeFileSync(cancelFile, "", "utf8");
  } catch {
    // A run that already ended needs no signal.
  }
}

/**
 * Spawns one headless run with stdout and stderr appended to `logPath`. A `cancelFile` makes the
 * child observe this attempt's cancel request on every platform; the child runs its normal SIGINT
 * handler and finalizes its transcript. POSIX keeps SIGINT and also receives the file.
 */
export async function spawnHeadless({
  args,
  cwd,
  logPath,
  cancelFile = null,
  onMessage = null,
  deps = {},
}) {
  if (deps.spawn) {
    return startedChild(await deps.spawn({ args, cwd, logPath, cancelFile, onMessage }));
  }
  if (cancelFile !== null) {
    mkdirSync(dirname(cancelFile), { recursive: true });
    rmSync(cancelFile, { force: true });
  }
  // Execa opens one shared append stream for both output streams. It closes the stream on a normal
  // end or a spawn failure.
  const subprocess = killTreeOnExit(
    execa(deps.nodePath ?? process.execPath, [deps.cliPath ?? cliPath(), ...args], {
      cwd,
      reject: false,
      stdin: "ignore",
      stdout: { file: logPath, append: true },
      stderr: { file: logPath, append: true },
      killDescendants: true,
      ipc: true,
      env: {
        ...process.env,
        ...(cancelFile === null ? {} : { AGENT_LOOP_CANCEL_FILE: cancelFile }),
        ...deps.env,
      },
    }),
  );
  const pid = subprocess.pid ?? null;
  let messageListener = null;
  if (typeof onMessage === "function" && subprocess.nodeChildProcess) {
    messageListener = (message) => {
      try {
        onMessage(message);
      } catch {
        // A malformed message never ends or crashes the supervisor.
      }
    };
    subprocess.nodeChildProcess.on("message", messageListener);
  }
  const finish = () => {
    if (messageListener !== null && subprocess.nodeChildProcess) {
      subprocess.nodeChildProcess.removeListener("message", messageListener);
      messageListener = null;
    }
    if (cancelFile !== null) rmSync(cancelFile, { force: true });
  };
  // With reject false, execa resolves a spawn failure as a failed result, not a rejection.
  const done = subprocess.then(
    (result) => {
      finish();
      return {
        exitCode: result.exitCode ?? null,
        error: result.failed ? result : null,
      };
    },
    (error) => {
      finish();
      return { exitCode: null, error };
    },
  );
  const cancel = (signal = "SIGINT") => {
    try {
      if (process.platform === "win32" && cancelFile !== null) requestCancel(cancelFile);
      else subprocess.kill(signal);
    } catch {
      // A run that already ended needs no signal.
    }
  };
  return startedChild({
    pid,
    startTime: pid === null ? null : await processStartTime(pid),
    done,
    kill: cancel,
    cancel,
    disconnect: () => {
      try {
        subprocess.nodeChildProcess?.disconnect?.();
      } catch {
        // A channel that already closed needs no disconnect.
      }
    },
    hardKill: () => {
      try {
        endSubprocessTree(subprocess);
      } catch {
        // A run that already ended needs no signal.
      }
    },
  });
}
/**
 * The line of a resumed attempt that keeps the uncommitted edits of a turn under the replaced
 * task of a loop that `batch set-task` stopped.
 */
export const TASK_REPLACEMENT_UNCOMMITTED_RULE =
  "The work tree holds uncommitted edits from a turn under the replaced task. Check them against this task before you build on them.";

/**
 * The identity of the task that a loop attempt ran, from its task text and source. Returns null
 * when neither is recorded, so a caller fails closed rather than hashing empty fields.
 */
export function taskIdentityDigest(loop) {
  const text = loop?.taskText ?? loop?.task ?? null;
  const source = loop?.taskSource ?? null;
  if (text === null && source === null) return null;
  return createHash("sha256").update(JSON.stringify({ text, source })).digest("hex");
}

/**
 * Whether the loop checkpoint proves that its current task differs from the task of the recorded
 * attempt (ADR 0381). A stored replacement mark or a recorded attempt digest proves the change.
 * A missing digest and a missing mark fail closed.
 */
export function taskWasReplaced(loop) {
  if (loop?.taskReplacementStopped === true) return true;
  const recorded = loop?.workerRefusalTaskDigest ?? null;
  const current = taskIdentityDigest(loop);
  return recorded !== null && current !== null && recorded !== current;
}

/**
 * Chooses the worker model for a replaced task after its stops and at admission (ADR 0381).
 * cause is "worker-refusal", "no-route", or "another". fallback is "usable" or "unusable".
 * reviewOnly ignores worker model refusals and returns the transcript model.
 * Returns { model, fallback, failure } with failure null, "aborted", or "worker-model-refused".
 * A null model is valid for the CLI default when failure is null.
 */
export function replacementWorkerModel({
  cause,
  fallback,
  fallbackModel,
  transcriptModel,
  transcriptModelRefused,
  reviewOnly = false,
}) {
  if (reviewOnly) return { model: transcriptModel, fallback: false, failure: null };
  const usableFallback = fallback === "usable" ? fallbackModel : null;
  if (cause === "worker-refusal") {
    return usableFallback !== null
      ? { model: usableFallback, fallback: true, failure: null }
      : { model: null, fallback: false, failure: "worker-model-refused" };
  }
  if (cause === "no-route" && usableFallback !== null) {
    return { model: usableFallback, fallback: true, failure: null };
  }
  if (transcriptModelRefused) {
    return { model: null, fallback: false, failure: "aborted" };
  }
  return { model: transcriptModel, fallback: false, failure: null };
}

/**
 * The line of a resumed attempt that keeps the uncommitted edits of a refused worker turn.
 */
export const WORKER_REFUSAL_UNCOMMITTED_RULE =
  "The work tree holds uncommitted edits from the refused worker turn. Check them before you build on them.";

/**
 * The line of a resumed attempt that keeps the leftover work of a killed worker turn (ADR 0370).
 */
export const INTERRUPTED_TURN_RULE =
  "A worker turn was interrupted before it ended. Check its uncommitted edits, local commits, and unfinished merge before you build on them.";

/**
 * The worker note for a reconciliation that kept leftover work, or null.
 * @param {{ uncommitted?: true, uncommittedSource?: "task-replacement" | "worker-refusal" | "interrupted-turn" }} decision
 */
export function uncommittedWorkerNote(decision) {
  if (decision?.uncommitted !== true) return null;
  if (decision.uncommittedSource === "interrupted-turn") return INTERRUPTED_TURN_RULE;
  return decision.uncommittedSource === "worker-refusal"
    ? WORKER_REFUSAL_UNCOMMITTED_RULE
    : TASK_REPLACEMENT_UNCOMMITTED_RULE;
}

/**
 * The task text of one item. An explicit per-item task replaces the template for that item and
 * renders the same placeholders.
 */
export function taskTextFor({ item, loop, prepared, title, branch }) {
  let text;
  if (typeof loop?.taskText === "string" && loop.taskText.trim() !== "") {
    text = loop.taskText;
  } else if (typeof item.task === "string" && item.task.trim() !== "") {
    text = renderTask(item.task, {
      issue: item.number ?? item.key,
      title: item.kind === "task" ? item.text : title,
      branch,
      repo: prepared.repo,
      repoSlug: prepared.repoSlug,
    });
  } else if (item.kind === "task") {
    const base = item.text ?? loop.text ?? "";
    const delivery =
      item.mode === "review-only"
        ? "Review the work in this work tree and finish after the reviewer turn."
        : `Commit the change on branch ${branch}, push it with \`git push -u origin ${branch}\`, and open one pull request against the base branch whose body states the task and holds no closing keyword.`;
    text = `${base}\n\n${delivery}`;
  } else {
    const template =
      item.kind === "pr" && prepared.taskTemplate === DEFAULT_TASK_TEMPLATE
        ? DEFAULT_PR_TASK_TEMPLATE
        : prepared.taskTemplate;
    text = renderTask(template, {
      issue: item.number ?? item.key,
      title,
      branch,
      repo: prepared.repo,
      repoSlug: prepared.repoSlug,
    });
  }
  return appendAdrRule(text, loop?.adrNumber ?? item.adrNumber ?? null);
}
