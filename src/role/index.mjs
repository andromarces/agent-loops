// `agent-loop role`: run one worker or reviewer turn, or one of the other
// subcommands: finish, abort, extend, declare-pr, refresh-local, set-model,
// wait-checks, overlap, or remove-state. All but overlap and remove-state run through the same
// guards as the headless loop, driven by a lifecycle state file instead of an in-process
// orchestrator; overlap reads work trees and writes nothing, and remove-state deletes the state
// directory of a terminal run. Stdout carries exactly one JSON envelope per invocation, except
// `--help`, which prints plain usage. All logs go to stderr.
import { defaultAgents, normalizeAgent, supportedAgents } from "../agents/index.mjs";
import { settleSessionPromptBytes } from "../agents/shared.mjs";
import { CHILD_ROLE_KINDS, openCodeOptionsError, reviewerSandboxError } from "../lib/args.mjs";
import { recordCliChange, recordModelChange } from "../lib/change-records.mjs";
import { REVIEW_ONLY_PR_REFUSAL } from "../lib/gate-refusal.mjs";
import { readProp } from "../lib/error-message.mjs";
import { DEFAULT_WAIT_SECONDS, waitChecks } from "../lib/checks/check-wait.mjs";
import { isSpawnedByRun } from "../lib/exec.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { withGitIdentityReads } from "../lib/git-read.mjs";
import { isSha256Hex } from "../lib/hash.mjs";
import { refreshLocalFile } from "../lib/local-file-changes.mjs";
import { normalizeLocalPath } from "../lib/local-files.mjs";
import { logInfo, setVerbose, setLogsToStderr } from "../lib/log.mjs";
import {
  TERMINAL_LIFECYCLES,
  cwdHash,
  readState,
  statePaths,
  writeState,
} from "../lib/runstate.mjs";
import { assertGitWorkTree } from "../lib/snapshot.mjs";
import { withStateLock } from "../lib/state-lock.mjs";
import { withTimeBound } from "../lib/time-bound.mjs";
import { cancelOnSigInt } from "../lib/sigint.mjs";
import { recheckKeptTurnTmpdir } from "../lib/turn-tmpdir.mjs";
import {
  heldIsolateRoles,
  heldReviewerSandbox,
  parseRoleArgsWithOperations,
  rejectInitFlagChanges,
  rejectMisplacedFlags,
  storedReviewerSandbox,
} from "./args.mjs";
import { isolateCliRefusal } from "../lib/isolate-roles.mjs";
import { workerNoBrowserRefusal } from "../lib/worker-no-browser.mjs";
import { workerNoShellRefusal } from "../lib/worker-no-shell.mjs";
import { waitOutcomeRules } from "../prompts/wait-outcomes.mjs";
import { dispatch, recordUncertainTurn } from "./dispatch.mjs";
import { RoleError, printEnvelope, errorResult, writeAllSync } from "./envelope.mjs";
import { finishRun } from "./finish.mjs";
import { overlapReportOf } from "./overlap.mjs";
import { removeState as removeRunState } from "./remove-state.mjs";
import { readStdin, refuseUnreadableGate, releaseWorkTreeLock, requireState } from "./state.mjs";

// Every operation of `agent-loop role`, in default-first usage order. `runEnding` marks an
// operation that ends, extends, changes the PR or a model, or refreshes the local state of a run.
// A child process of that run never runs one. `holdsSleep` marks an operation that starts the
// sleep assertion helper at the CLI entry point.
const ROLE_OPERATIONS = [
  { name: "dispatch", runEnding: false, holdsSleep: true, run: dispatch },
  { name: "finish", runEnding: true, holdsSleep: false, run: finish },
  { name: "abort", runEnding: true, holdsSleep: false, run: abort },
  { name: "extend", runEnding: true, holdsSleep: false, run: extend },
  { name: "declare-pr", runEnding: true, holdsSleep: false, run: declarePr },
  { name: "refresh-local", runEnding: true, holdsSleep: false, run: refreshLocal },
  { name: "set-model", runEnding: true, holdsSleep: false, run: setModel },
  { name: "wait-checks", runEnding: false, holdsSleep: true, run: waitChecksOperation },
  { name: "overlap", runEnding: false, holdsSleep: false, run: overlap },
  { name: "remove-state", runEnding: true, holdsSleep: false, run: removeState },
];

const OPERATION_NAMES = ROLE_OPERATIONS.map((operation) => operation.name);
const OPERATION_SYNTAX = OPERATION_NAMES.join("|");
const LAST_OPERATION = OPERATION_NAMES.at(-1);

const ROLE_USAGE = [
  `Usage: agent-loop role [${OPERATION_SYNTAX}] [flags]`,
  "",
  `Runs ${OPERATION_NAMES.slice(0, -1).join(", ")}, or ${LAST_OPERATION}.`,
  "All but wait-checks and overlap act on a run, from a lifecycle state file.",
  "wait-checks reads required checks, and overlap reads work trees. One JSON object on stdout,",
  "except this help; logs on stderr.",
  "",
  "Dispatch: agent-loop role dispatch --role worker|reviewer --prompt-file <path>",
  "Init task: --task <text> or --task-file <path|-> (- reads stdin; then pass --prompt-file).",
  "Init option: --report-format json (default json).",
  "Overlap: agent-loop role overlap --cwd <work tree> --cwd <work tree> ... [--base <ref>]",
  "Overlap envelope: {status, groups: [{cwds, paths}], unknown}.",
  "Remove state: agent-loop role remove-state --cwd <work tree>",
  "Remove-state envelope: {status, removed, lifecycle?, reason?}.",
  "",
  "-h, --help  Show this help. Run agent-loop --help for every role flag.",
].join("\n");

/**
 * Parses `agent-loop role [<operation>] [flags]` against the operation table, so the table is the
 * one source for the accepted names and the default operation.
 */
export function parseRoleArgs(argv) {
  return parseRoleArgsWithOperations(argv, ROLE_OPERATIONS);
}

/**
 * True when a `role` command starts the sleep assertion helper. Only `dispatch` (also the
 * default operation with no name) and `wait-checks` start it; `--help` and an invalid command
 * start none. Reads the operation table, so each operation states the rule.
 */
export function roleOperationHoldsSleep(argv) {
  let args;
  try {
    args = parseRoleArgs(argv);
  } catch {
    return false;
  }
  if (args.help) return false;
  return (
    ROLE_OPERATIONS.find((operation) => operation.name === args.operation)?.holdsSleep === true
  );
}

/**
 * Runs `fn(state, paths)` under the state lock for a run that is not terminal.
 * Rejects init-flag changes and a terminal lifecycle first. `requireOptions`
 * goes to `requireState`, except `releaseTerminalLock`, which releases a stale own lock on a
 * terminal run. `allowed` goes to `rejectInitFlagChanges`, and a set
 * `parentOperation` names a parent-edit operation. A missing `--parent-session` is refused
 * before the lock. One that differs from the stored id is refused on the state between
 * `requireState` and the init-flag check, so that refusal wins over both.
 */
function withOpenRun(args, requireOptions, fn, allowed = [], parentOperation = null) {
  if (parentOperation !== null) requireParentSessionFlag(args, parentOperation);
  const paths = statePaths({ cwd: args.cwd });
  return withStateLock(paths.lockFile, async () => {
    const state = requireState(await readState(paths.stateFile), args.cwd, requireOptions);
    if (parentOperation !== null) requireStoredParentSession(args, state);
    rejectInitFlagChanges(args, state, allowed);
    if (TERMINAL_LIFECYCLES.has(state.lifecycle)) {
      // A crash between the terminal state write and the unlock leaves the run's own lock behind.
      // A later finish or abort releases that lock, and keeps a lock that names another owner.
      if (requireOptions.releaseTerminalLock) {
        await releaseWorkTreeLock(args.cwd);
      }
      throw new RoleError(`Run is already ${state.lifecycle}.`);
    }
    // A later call on an interrupted run re-checks the turn directory. The call that marked it
    // interrupted kept that directory while a process of the dead child group ran.
    if (state.lifecycle === "interrupted") {
      await recheckKeptTurnTmpdir(state.lastDispatch?.turnTmpdir);
    }
    return fn(state, paths);
  });
}

/** `finish`: ends an active run through the gate in `finishRun`. */
async function finish(args, { stdin = readStdin, gh, signal } = {}) {
  rejectMisplacedFlags(args, "finish");

  return withOpenRun(
    args,
    { needsBudget: true, releaseTerminalLock: true },
    (state, paths) => finishRun(args, state, paths, { stdin, gh, signal }),
    ["reportFormat"],
  );
}

/**
 * `abort`: records the reason and ends the run; accepted from any non-terminal lifecycle. It does
 * not read a damaged recorded reviewer sandbox mode, because it runs no reviewer turn (ADR 0038).
 */
async function abort(args) {
  rejectMisplacedFlags(args, "abort");

  return withOpenRun(
    args,
    { releaseTerminalLock: true },
    async (state, paths) => {
      // A dispatch process that died mid-turn left its charged turn unrecorded and its turn
      // directory with no owner. The lock acquisition proved the owner is dead, so do the recovery
      // steps of the interrupted transition before the run ends.
      if (state.lifecycle === "dispatched") await recordUncertainTurn(state);
      state.lifecycle = "aborted";
      state.reason = args.reason;
      await writeState(paths.stateFile, state);
      await releaseWorkTreeLock(args.cwd);
      logInfo(`run aborted: ${args.reason}`);
      return { exitCode: 0, payload: { status: "ok", lifecycle: "aborted" } };
    },
    ["reviewerSandbox", "reportFormat", "isolateRoles"],
  );
}

/**
 * `extend`: raises `maxSteps` of a non-terminal run in place. The stored role
 * session ids and first-turn tracking keep working, where a new run starts
 * every role on a new session. The new value must exceed both `stepsUsed`
 * and the current `maxSteps`; `--max-steps` already passed the init range check
 * at parse time. The change is appended to `budgetChanges` with the steps used at
 * that point, so the history shows where the budget moved (ADR 0014). The
 * lifecycle is left as it is: an `interrupted` run stays interrupted.
 */
async function extend(args) {
  rejectMisplacedFlags(args, "extend");
  if (args.maxSteps === null) {
    throw new RoleError("extend requires --max-steps <count>.");
  }

  return withOpenRun(
    args,
    { needsBudget: true },
    async (state, paths) => {
      if (args.maxSteps <= state.stepsUsed) {
        throw new RoleError(
          `--max-steps must be larger than stepsUsed (${state.stepsUsed}), got: ${args.maxSteps}.`,
        );
      }
      if (args.maxSteps <= state.maxSteps) {
        throw new RoleError(
          `--max-steps must be larger than the current maxSteps (${state.maxSteps}), got: ${args.maxSteps}.`,
        );
      }
      if (!Array.isArray(state.budgetChanges)) {
        state.budgetChanges = [];
      }
      state.budgetChanges.push({
        from: state.maxSteps,
        to: args.maxSteps,
        stepsUsed: state.stepsUsed,
        at: new Date().toISOString(),
      });
      state.maxSteps = args.maxSteps;
      await writeState(paths.stateFile, state);
      logInfo(`step budget raised to ${state.maxSteps} (${state.stepsUsed} steps used)`);
      return {
        exitCode: 0,
        payload: {
          status: "ok",
          lifecycle: state.lifecycle,
          maxSteps: state.maxSteps,
          stepsUsed: state.stepsUsed,
        },
      };
    },
    ["maxSteps"],
    "extend",
  );
}

/**
 * `declare-pr`: sets `pr` of an active or interrupted run that declared none at init, for a run
 * whose worker opens the pull request. The change is one way, unset to a number: a run that
 * already holds a PR refuses it, so the declared PR cannot move. After it the run behaves as
 * one that passed `--pr` at init. A reviewer turn supplies the required-check status, and a finish
 * must end through `--require-ci <pr>`. `review-only` refuses it, as it refuses `--pr`.
 */
async function declarePr(args, { gh, signal } = {}) {
  rejectMisplacedFlags(args, "declare-pr");
  if (args.pr === null) {
    throw new RoleError("declare-pr requires --pr <pr>.");
  }

  return withOpenRun(
    args,
    {},
    async (state, paths) => {
      if (state.mode === "review-only") {
        throw new RoleError(REVIEW_ONLY_PR_REFUSAL);
      }
      if ((state.pr ?? null) !== null) {
        throw new RoleError(
          `declare-pr is refused: the run already declares PR ${state.pr}, and the declaration cannot change.`,
        );
      }
      await refuseUnreadableGate("declare-pr", { pr: args.pr, cwd: args.cwd, gh, signal });
      state.pr = args.pr;
      await writeState(paths.stateFile, state);
      logInfo(`run declared PR ${state.pr} (${state.stepsUsed} steps used)`);
      return {
        exitCode: 0,
        payload: { status: "ok", lifecycle: state.lifecycle, pr: state.pr },
      };
    },
    ["pr"],
    "declare-pr",
  );
}

/**
 * `refresh-local`: copies one copied local file's source over its run copy and stores the new hash.
 * It replaces nothing and writes no state when the copy already holds the source bytes and the
 * stored hash matches.
 * The call needs the stored parent session id on a non-terminal run, and a child role cannot run it.
 * The path must be one that init copied or adopted, with a stored hash.
 * The copy must still equal that hash, so a turn edit is refused and stays reported as a breach.
 * Other paths keep their stored hashes, and the envelope names the path only, never content or a hash.
 */
async function refreshLocal(args, { signal } = {}) {
  rejectMisplacedFlags(args, "refresh-local");
  if (args.localPath === null) {
    throw new RoleError("refresh-local requires --path <path>.");
  }

  return withOpenRun(
    args,
    {},
    async (state, paths) => {
      if (state.copyLocalFiles === false || !Array.isArray(state.localFilesCopied)) {
        throw new RoleError("refresh-local is refused: the run copied no local files.");
      }
      let rel;
      try {
        rel = normalizeLocalPath(args.localPath);
      } catch (err) {
        throw new RoleError(err.message.replace(/^--copy-local-path/, "refresh-local --path"));
      }
      if (!state.localFilesCopied.includes(rel)) {
        throw new RoleError(
          `refresh-local --path ${JSON.stringify(rel)} is refused: init did not copy or adopt it.`,
        );
      }
      const hashes = state.localFilesCopiedSha256;
      const expected = isJsonObject(hashes) ? hashes[rel] : undefined;
      if (!isSha256Hex(expected)) {
        throw new RoleError(
          `refresh-local --path ${JSON.stringify(rel)} is refused: the run holds no stored hash for it, so it cannot prove the copy unchanged.`,
        );
      }
      let hash;
      try {
        hash = await refreshLocalFile(args.cwd, rel, { signal, expectedCopyHash: expected });
      } catch (err) {
        if (err?.isCanceled) {
          throw err;
        }
        throw new RoleError(err.message);
      }
      // An unchanged hash leaves the state file untouched, so a no-op writes nothing.
      if (hash !== expected) {
        state.localFilesCopiedSha256 = { ...hashes, [rel]: hash };
        await writeState(paths.stateFile, state);
      }
      logInfo(`local file refresh complete: ${rel} (${state.stepsUsed} steps used)`);
      return {
        exitCode: 0,
        payload: { status: "ok", lifecycle: state.lifecycle, path: rel },
      };
    },
    [],
    "refresh-local",
  );
}

/**
 * `set-model`: replaces the model of one role that has completed no turn.
 * A model that the CLI refused on the first turn of that role is repaired on the same run.
 * `abort` and a new run start every role on a new session. The role is the one whose
 * `--<role>-model` flag the call carries, and exactly one is required. Only an `active` run takes
 * it: a `dispatched` or `interrupted` run can still have a child on the old model. A role with an
 * `ok` turn is refused, because its conversation already ran on the old model.
 * The reviewer is one exception: when its latest turn is a `provider-safety` refusal, with or
 * without an earlier `ok` turn, a changed model or CLI clears its session id, so the next reviewer
 * turn starts a new session with the init task again. A CLI change also requires
 * `--reviewer <cli>`, a CLI that an adapter supports, and a model and effort that the new CLI
 * accepts. The worker is another exception: when its latest turn failed with `refusedModel` after an
 * earlier `ok` turn, or with `transient: "no-route"` or `quotaExhausted` with or without one, a
 * changed model clears its session id, so the next worker turn starts a new session with the init
 * task. The reviewer session, the step count, and the turn history stay. A changed `--worker-model`
 * with `--user-approved` also clears the worker session after an `ok` worker turn, when the user
 * approved the change.
 */
async function setModel(args, { agents = {} } = {}) {
  rejectMisplacedFlags(args, "set-model");
  if (args.worker !== null && args.workerModel === null) {
    throw new RoleError("set-model --worker requires --worker-model.");
  }
  const named = CHILD_ROLE_KINDS.filter((name) => args[`${name}Model`] !== null);
  if (named.length !== 1) {
    throw new RoleError("set-model requires exactly one of --worker-model and --reviewer-model.");
  }
  const [roleName] = named;
  const model = args[`${roleName}Model`];
  const requestedReviewerKind = args.reviewer === null ? null : normalizeAgent(args.reviewer);
  const requestedWorkerKind = args.worker === null ? null : normalizeAgent(args.worker);

  return withOpenRun(
    args,
    {},
    async (state, paths) => {
      if (state.lifecycle !== "active") {
        throw new RoleError(
          `set-model is refused while the run is ${state.lifecycle}: only an active run takes a model change.`,
        );
      }
      const role = state.roles?.[roleName];
      if (!role) {
        throw new RoleError(`set-model is refused: the run has no ${roleName}.`);
      }
      const cliChangedReviewer =
        roleName === "reviewer" &&
        requestedReviewerKind !== null &&
        requestedReviewerKind !== role.kind;
      const cliChangedWorker =
        roleName === "worker" && requestedWorkerKind !== null && requestedWorkerKind !== role.kind;
      const cliChanged = cliChangedReviewer || cliChangedWorker;
      if (
        roleName !== "reviewer" &&
        (cliChangedReviewerFlag(args, state) || args.reviewer !== null)
      ) {
        throw new RoleError(
          "set-model is refused: a CLI change names only the reviewer, with --reviewer and --reviewer-model.",
        );
      }
      if (roleName !== "worker" && args.worker !== null) {
        throw new RoleError(
          "set-model is refused: a CLI change names only the worker, with --worker and --worker-model.",
        );
      }
      if (roleName === "worker" && args.reviewer !== null) {
        throw new RoleError(
          "set-model is refused: a reviewer flag cannot be combined with a worker change.",
        );
      }
      if (roleName === "reviewer" && args.worker !== null) {
        throw new RoleError(
          "set-model is refused: a worker flag cannot be combined with a reviewer change.",
        );
      }
      const roleTurns = Array.isArray(state.turns)
        ? state.turns.filter((turn) => turn.role === roleName)
        : null;
      const latestTurn = roleTurns?.at(-1);
      // A reviewer takes the change after a provider-safety refusal, with or without an earlier
      // `ok` turn, because the new session starts empty. A first Codex refusal can keep a thread
      // id, so that id must not be resumed. Only the latest turn counts: a later turn closes the
      // exception.
      const afterProviderSafetyRefusal =
        roleName === "reviewer" &&
        roleTurns !== null &&
        latestTurn?.status === "error" &&
        latestTurn.refusal === "provider-safety";
      // A worker takes the change after a refused model, with or without an earlier `ok` turn.
      // The refusedModel rule for a run with no `ok` worker turn keeps the stored session. A
      // no-route turn clears the session with or without an earlier `ok` turn.
      const workerHasOkTurn = roleTurns?.some((turn) => turn.status === "ok") ?? false;
      const afterWorkerModelRefusal =
        roleName === "worker" &&
        workerHasOkTurn &&
        latestTurn?.status === "error" &&
        typeof latestTurn.refusedModel === "string" &&
        latestTurn.refusedModel !== "";
      // A no-route failure can mean that the provider retired the model, so it opens the same
      // worker exception, with or without an earlier `ok` turn. A first failed turn can keep a
      // session id, and that session must not resume on the new model. Other transient classes
      // keep the exception closed. An exhausted quota opens it the same way, because the worker
      // model cannot run.
      const afterWorkerModelUnavailable =
        roleName === "worker" &&
        latestTurn?.status === "error" &&
        (latestTurn.transient === "no-route" || latestTurn.quotaExhausted === true);
      const afterWorkerException = afterWorkerModelRefusal || afterWorkerModelUnavailable;
      // An explicit user approval lets the parent switch the worker model after an ok turn that
      // made no progress. The new session starts with the init task, like the other worker exception.
      const afterApprovedWorkerReset =
        roleName === "worker" && args.userApproved === true && workerHasOkTurn;
      const workerCliSignal =
        roleName === "worker" &&
        latestTurn?.status === "error" &&
        (latestTurn.transient === "no-route" ||
          latestTurn.quotaExhausted === true ||
          (typeof latestTurn.refusedModel === "string" && latestTurn.refusedModel !== ""));
      if (
        roleTurns === null ||
        (!afterProviderSafetyRefusal &&
          !afterWorkerException &&
          !afterApprovedWorkerReset &&
          roleTurns.some((turn) => turn.status === "ok"))
      ) {
        throw new RoleError(
          `set-model is refused: the ${roleName} completed a turn, or the run kept no turn history, so its conversation may hold the earlier model.`,
        );
      }
      if (cliChangedReviewer && !afterProviderSafetyRefusal) {
        throw new RoleError(
          "set-model is refused: a CLI change needs a reviewer whose latest turn is a provider-safety refusal.",
        );
      }
      if (cliChangedWorker && !(workerCliSignal || args.userApproved === true)) {
        throw new RoleError(
          "set-model is refused: a worker CLI change needs a latest worker turn with refusedModel, transient no-route, or quotaExhausted, or --user-approved.",
        );
      }
      const nextKind = cliChangedReviewer
        ? requestedReviewerKind
        : cliChangedWorker
          ? requestedWorkerKind
          : role.kind;
      const previousKind = role.kind;
      // A CLI switch replaces the role's model and effort together, so an omitted effort clears it.
      const nextEffort = cliChangedReviewer
        ? args.reviewerEffort
        : cliChangedWorker
          ? args.workerEffort
          : role.effort;
      if (cliChanged && !supportedAgents.has(nextKind) && !Object.hasOwn(agents ?? {}, nextKind)) {
        throw new RoleError(
          `Unsupported ${roleName} CLI: ${roleName === "reviewer" ? args.reviewer : args.worker}.`,
        );
      }
      if (cliChangedReviewer) {
        // A stored Codex sandbox is a CLI-specific containment. A target that does not support it
        // must not drop it, and a target that does support it keeps its recorded mode. A run with
        // no stored sandbox and a target other than Codex carries no option to compare.
        const heldSandbox =
          previousKind === "codex" ? storedReviewerSandbox(state) : heldReviewerSandbox(state);
        if (heldSandbox !== null && nextKind !== "codex") {
          const sandboxRefusal = reviewerSandboxError(
            heldSandbox === "none" ? null : heldSandbox,
            nextKind,
          );
          if (sandboxRefusal) {
            throw new RoleError(sandboxRefusal);
          }
        }
      }
      if (cliChangedWorker) {
        if (state.workerNoShell === true) {
          const refusal = workerNoShellRefusal(args.worker);
          if (refusal) throw new RoleError(refusal);
        }
        if (state.workerNoBrowser === true) {
          const refusal = workerNoBrowserRefusal(args.worker);
          if (refusal) throw new RoleError(refusal);
        }
      }
      if (cliChanged && heldIsolateRoles(state).includes(roleName)) {
        const refusal = isolateCliRefusal(
          roleName,
          cliChangedReviewer ? args.reviewer : args.worker,
        );
        if (refusal) throw new RoleError(refusal);
      }
      // Apply the same model and effort rule that init applies for the next CLI. A model or effort
      // that init only passes through stays accepted on a CLI switch.
      if (
        !cliChanged &&
        normalizeAgent(nextKind) === "opencode" &&
        role.effort &&
        typeof model === "string" &&
        model.includes("#")
      ) {
        const baseModel = model.split("#")[0];
        throw new RoleError(
          `--${roleName}-model "${model}" already contains a variant and is refused while the stored effort ${JSON.stringify(role.effort)} stays. Omit the variant and pass --${roleName}-model "${baseModel}".`,
        );
      }
      const refusal = openCodeOptionsError(roleName, nextKind, model, nextEffort);
      if (refusal) {
        throw new RoleError(refusal);
      }
      const previousModel = role.model ?? null;
      const modelChanged = model !== previousModel;
      if (!modelChanged && !cliChanged) {
        // Idempotent success: no change happened, so no history entry and no state write.
        return {
          exitCode: 0,
          payload: {
            status: "ok",
            lifecycle: state.lifecycle,
            role: roleName,
            model,
            previousModel,
          },
        };
      }
      const at = new Date().toISOString();
      if (modelChanged) recordModelChange(state, roleName, previousModel, model, at);
      if (cliChanged) recordCliChange(state, roleName, previousKind, nextKind, at);
      // The new reviewer kind does not take the Codex sandbox option. A contained mode was refused
      // above, so only a `none` mode or an absent field remains.
      if (cliChangedReviewer && nextKind !== "codex") {
        delete state.reviewerSandbox;
        delete state.reviewerWorkspaceWrite;
      }
      // The role keeps its stored session id, which is `null` or unconfirmed after a refused first
      // turn. A successful change on the provider-safety path or a worker exception path
      // starts a new session, so the old id, its unconfirmed mark, and a replaced-conversation mark
      // go. A CLI change reaches this path only, so the new CLI never resumes the old CLI's session.
      if (
        afterProviderSafetyRefusal ||
        afterWorkerException ||
        afterApprovedWorkerReset ||
        cliChangedWorker
      ) {
        role.sessionId = null;
        delete role.sessionUnconfirmed;
        delete role.conversationReplaced;
        delete role.pendingFullRules;
        delete role.compactedInstructionsPending;
        delete role.bodyEditRulesPending;
        delete role.taskSentTo;
        delete role.timeoutWorkerNotePending;
        delete role.resolvedModel;
        delete role.resolvedModelSource;
      }
      settleSessionPromptBytes(role, 0);
      role.kind = nextKind;
      role.model = model;
      role.effort = nextEffort;
      await writeState(paths.stateFile, state);
      logInfo(
        cliChanged
          ? `${roleName} CLI replaced (${previousKind} -> ${nextKind}) (${state.stepsUsed} steps used)`
          : `${roleName} model replaced (${state.stepsUsed} steps used)`,
      );
      return {
        exitCode: 0,
        payload: {
          status: "ok",
          lifecycle: state.lifecycle,
          role: roleName,
          model,
          previousModel,
          ...(cliChanged ? { kind: nextKind, previousKind } : {}),
        },
      };
    },
    ["roleModel", "reviewerCli", "workerCli"],
    "set-model",
  );
}

/** True when the call names a reviewer CLI other than the stored one. */
function cliChangedReviewerFlag(args, state) {
  return (
    args.reviewer !== null &&
    normalizeAgent(args.reviewer) !== (state.roles?.reviewer?.kind ?? null)
  );
}

function requireParentSessionFlag(args, operation) {
  if (args.parentSession === null) {
    throw new RoleError(
      `${operation} requires --parent-session (the harness session id the run was started with).`,
    );
  }
}

/**
 * The caller must pass the run's stored parent session id, the id the parent-edit guard matches.
 * The refusal does not name the stored id.
 * known-limit: the id check does not identify the caller. The spawn-time run marker refuses a
 * child of this run (executeRoleCommand), but a child that clears its environment passes both
 * checks.
 */
function requireStoredParentSession(args, state) {
  if (args.parentSession !== state.parentSession) {
    throw new RoleError("--parent-session does not match the run's parent session.");
  }
}

/**
 * `overlap`: prints the changed-file groups of two or more work trees, each head against the merge
 * base with the base branch that the runs share. It takes no `--parent-session` and reads no run
 * state or lock. A work tree whose read fails logs one warning that names it and is reported in
 * `unknown`, never as no overlap. It merges, combines, tests, and writes nothing.
 */
async function overlap(args, { warn, signal } = {}) {
  rejectMisplacedFlags(args, "overlap");
  if (args.cwds.length < 2) {
    throw new RoleError("overlap requires two or more --cwd work trees.");
  }
  const report = await overlapReportOf({ cwds: args.cwds, base: args.base, warn, signal });
  return { exitCode: 0, payload: { status: "ok", ...report } };
}

/**
 * `remove-state`: removes the state directory of a `finished`, `aborted`, or `halted` run.
 * It takes only `--cwd`, `--verbose`, and `--help`. The work tree need not exist, and the call
 * passes the `--cwd` spelling that init used. A non-terminal lifecycle, a missing or unreadable
 * state file, a held state lock, a link or non-directory at the path, a recorded live child
 * process, a live Claude session holder, and a process-table read failure of that holder check
 * keep the directory and name the reason. A `--cwd` with no state directory exits 0 and removes
 * nothing, and the lock acquire never creates it. The command renames the directory aside before
 * the delete, so a failed delete leaves a tombstone that a retry removes. After the directory is
 * gone, it removes the run's session entry and then the session directory when empty, under a
 * per-session entry lock; a missing entry or directory is not a failure, and a failed cleanup
 * leaves the tombstone for a retry.
 */
async function removeState(args, deps) {
  rejectMisplacedFlags(args, "remove-state");
  const allowed = new Set(["--cwd", "--verbose", "--help", "-h"]);
  for (const flag of args.providedFlags ?? []) {
    if (!allowed.has(flag)) throw new RoleError(`${flag} is not valid for remove-state.`);
  }
  return removeRunState(args, deps);
}

/**
 * `wait-checks`: polls the required checks of `--pr`, or every check of its head with `--all`.
 * It stops when none is pending, a conflict is read, or the bound elapses, then prints the states.
 * `--expect <name>` (repeatable, with `--all`) waits until each named check has a run on the head,
 * so a late check is not missed.
 * `--head <sha>` waits until the PR head is that commit, and the result names that commit in `head`.
 * It reads status only, so it touches no run state and needs no init, and it applies the same `--cwd` rule as `dispatch`.
 * The bound starts at command entry, defaults to 300 seconds, and refuses `--timeout 0`.
 */
async function waitChecksOperation(
  args,
  {
    gh,
    signal,
    // The same monotonic clock that the wait uses, in whole milliseconds.
    // The bound cannot move with wall time, and every child timeout stays an integer.
    now = () => Math.floor(performance.now()),
    sleep,
    // `assertWorkTree` is the real `assertGitWorkTree` unless a caller injects it.
    // A test can spend clock time on validation and check that the time comes out of the bound.
    assertWorkTree = assertGitWorkTree,
    // Injectable so a test can use a short ceiling; production keeps the wait default.
    childExitCeilingMs,
  } = {},
) {
  rejectMisplacedFlags(args, "wait-checks");
  if (args.pr === null) {
    throw new RoleError("wait-checks requires --pr <pr>.");
  }
  if (args.timeoutProvided && args.timeout === null) {
    // An unbounded wait is the outcome this operation exists to prevent.
    throw new RoleError("wait-checks refuses --timeout 0: the wait must stay bounded.");
  }
  // Taken at command entry, so no step of the command pushes it past the stated bound.
  // Work-tree validation, every read, and the pauses between reads all come out of it.
  // Validation and every read share the bound, and the read runs in the `--cwd` work tree.
  const deadline = now() + (args.timeout ?? DEFAULT_WAIT_SECONDS) * 1000;
  const remaining = deadline - now();
  if (remaining > 0) {
    // The validation runs inside the same bound, so a hung `git` cannot add its
    // own time to the command. It refuses on the bound, because this command
    // reads only a work tree that the probe confirmed.
    await withTimeBound(
      remaining,
      "--cwd validation did not complete within the wait bound, so the work tree was not confirmed.",
      ({ stopped }) =>
        Promise.race([assertWorkTree(args.cwd, { timeoutMs: remaining, signal }), stopped]),
    );
  }
  // The command returns within the bound plus the child-exit ceiling the wait adds on a bound it reached.
  // The check states are read from the commit by SHA.
  // The rules of the outcome ride on the envelope only when the caller asks (issue #2720).
  const withRules = (payload, sourceRefusal = false) =>
    args.outcomeRules === null
      ? payload
      : {
          ...payload,
          outcomeRules: waitOutcomeRules(payload, {
            ...args.outcomeRules,
            allRun: args.all,
            bound: args.timeout ?? DEFAULT_WAIT_SECONDS,
            sourceRefusal,
          }),
        };
  try {
    const result = await waitChecks({
      pr: args.pr,
      cwd: args.cwd,
      deadline,
      all: args.all,
      expect: args.expect,
      head: args.head,
      gh,
      now,
      sleep,
      childExitCeilingMs,
      signal,
    });
    return { exitCode: 0, payload: withRules({ status: "ok", pr: args.pr, ...result }) };
  } catch (err) {
    const failure = errorResult(err);
    // A cancel is no read outcome, so it carries no rule.
    if (failure.exitCode !== 1) return failure;
    return {
      ...failure,
      payload: withRules(failure.payload, readProp(err, "sourceRefusal") === true),
    };
  }
}

/**
 * Executes one parsed role command. Returns `{ exitCode, payload }`; the
 * payload is the JSON envelope. Unexpected failures become `status: "error"`
 * envelopes instead of stack traces on stdout.
 */
export async function executeRoleCommand(args, deps = {}) {
  try {
    const operation = ROLE_OPERATIONS.find((entry) => entry.name === args.operation);
    if (!operation) {
      throw new RoleError(`Unsupported operation: ${args.operation}`);
    }
    if (operation.runEnding && isSpawnedByRun(cwdHash(args.cwd))) {
      throw new RoleError(
        `${args.operation} is refused for a child role; only the parent session runs it.`,
      );
    }
    return await withGitIdentityReads(() => operation.run(args, deps));
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * Entry point for `agent-loop role ...`. Prints exactly one JSON envelope on
 * stdout and sets the process exit code, except `--help`, which prints plain
 * usage and exits 0. All lifecycle logging goes to stderr. A stdout write that
 * fails leaves no envelope to print, so it exits non-zero with a stderr message.
 */
export async function main(argv, { agents = defaultAgents, gh } = {}) {
  setLogsToStderr(true);

  const controller = new AbortController();
  // One guard for every envelope of the run, so stdout holds exactly one. The normal path and the
  // second SIGINT share it: a state other than "idle" blocks a second envelope.
  const envelope = { state: "idle", done: null };
  const emitEnvelope = (payload, exitCode) => {
    if (envelope.state !== "idle") return Promise.resolve();
    envelope.state = "writing";
    // Set before the write starts: a SIGINT can arrive inside the write call.
    let settle;
    envelope.done = new Promise((resolve) => {
      settle = resolve;
    });
    return printEnvelope(payload, exitCode).finally(() => {
      envelope.state = "done";
      settle();
    });
  };
  // Parsed before the listeners, because only `dispatch` opts in to the Windows console events. No
  // signal reaches a listener during this synchronous parse.
  let args;
  let parseError;
  try {
    args = parseRoleArgs(argv);
    setVerbose(args.verbose);
  } catch (err) {
    parseError = err;
  }
  const removeSigIntListener = cancelOnSigInt(controller, {
    consoleEvents: args?.operation === "dispatch" && !args.help,
    onForceExit: () => {
      // A write in flight finishes first, so the exit never cuts it.
      if (envelope.state === "writing") return envelope.done;
      if (envelope.state === "done") return undefined;
      envelope.state = "done";
      // A state save can be in flight, so the cancel envelope names no budget. The parent reads
      // the state file after the restart (ADR 0033).
      const { payload } = errorResult({ isCanceled: true });
      writeAllSync(1, `${JSON.stringify(payload)}\n`);
      return undefined;
    },
  });

  try {
    if (!args) {
      const { payload } = errorResult(parseError);
      await emitEnvelope(payload, 1);
      return;
    }

    if (args.help) {
      console.log(ROLE_USAGE);
      return;
    }

    const { exitCode, payload } = await executeRoleCommand(args, {
      agents,
      signal: controller.signal,
      gh,
    });

    await emitEnvelope(payload, exitCode);
  } finally {
    removeSigIntListener();
  }
}
