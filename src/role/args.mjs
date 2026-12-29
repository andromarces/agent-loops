// Arguments of `agent-loop role`: parsing, and the refusal of a flag that belongs to another operation.
// It also holds the checks that run at init, and the refusal of an init flag that a later call changes.
import { resolve } from "node:path";
import { normalizeAgent, supportedAgents } from "../agents/index.mjs";
import {
  CHILD_ROLE_KINDS,
  ROLE_FLAG_BY_OPTION,
  REVIEWER_SANDBOX_MODES,
  REPORT_FORMATS,
  TASK_SOURCE_CONFLICT,
  initRefusal,
  parseFlags,
  recordedReviewerSandbox,
  roleFlags,
} from "../lib/args.mjs";
import { isFullSha } from "../lib/git-sha.mjs";
import { sha256 } from "../lib/hash.mjs";
import { normalizeLocalPath } from "../lib/local-files.mjs";
import {
  isolateRolesRefusal,
  normalizeStoredIsolateRoles,
  parseIsolateRoles,
} from "../lib/isolate-roles.mjs";
import { workerNoBrowserRefusal } from "../lib/worker-no-browser.mjs";
import { workerNoShellRefusal } from "../lib/worker-no-shell.mjs";
import { isContextLimit, resolveContextLimit } from "../lib/context-limit.mjs";
import { parseOutcomeRules } from "../prompts/wait-outcomes.mjs";
import { RoleError } from "./envelope.mjs";

const INIT_FIELDS = [
  "task",
  "mode",
  "parentSession",
  "maxSteps",
  "timeout",
  "pr",
  "testCmdTimeout",
  "sessionPromptBytes",
];

/**
 * The report format that a run state records. A `markdown` state, and a state with no stored
 * format, are refused with the format named, because no stored format reads as `markdown`.
 * @throws {RoleError} when the field is absent, `markdown`, or not a report format
 */
export function isLegacyStoredFormat(state) {
  const format = state.reportFormat;
  return format === undefined || format === null || format === "markdown";
}

export function storedReportFormat(state) {
  const format = state.reportFormat;
  if (format === undefined || format === null || format === "markdown") {
    throw new RoleError(
      "State file field reportFormat is markdown (or absent, which reads as markdown): a markdown state cannot be resumed.",
    );
  }
  if (!REPORT_FORMATS.includes(format)) {
    throw new RoleError(
      `State file field reportFormat must be one of ${REPORT_FORMATS.join(", ")}, got: ${JSON.stringify(format)}.`,
    );
  }
  return format;
}

/**
 * The context limit that a state file holds. A state from before the flag has no field and takes
 * the default, which no flag named (ADR 0414).
 * @throws {RoleError} when the field is present and is not a limit record
 */
export function storedContextLimit(state) {
  if (state.contextLimit === undefined) return resolveContextLimit();
  if (!isContextLimit(state.contextLimit)) {
    throw new RoleError(
      `State file field contextLimit is invalid: ${JSON.stringify(state.contextLimit)}.`,
    );
  }
  return state.contextLimit;
}

/**
 * The reviewer sandbox mode that a state file holds, or null for a reviewer that is not Codex. A
 * state file from before ADR 0038 has no `reviewerSandbox` field. It gets `workspace-write` when it
 * holds the legacy `reviewerWorkspaceWrite: true`, and `read-only` otherwise, never `none`. A field
 * that is present with any other value, `null` included, is refused for every reviewer kind. The
 * run cannot tell which sandbox it recorded.
 * @throws {RoleError} when the field is present and is not one of the three modes
 */
export function storedReviewerSandbox(state) {
  const mode = recordedReviewerSandbox(state.reviewerSandbox, state.reviewerWorkspaceWrite);
  if (mode === null) {
    throw new RoleError(
      `State file field reviewerSandbox must be one of ${REVIEWER_SANDBOX_MODES.join(", ")}, got: ${JSON.stringify(state.reviewerSandbox)}.`,
    );
  }
  return state.roles?.reviewer?.kind === "codex" ? mode : null;
}

/**
 * The reviewer sandbox mode that the state records, or null when it records no field. Unlike
 * storedReviewerSandbox, this reads the fields for every reviewer kind, so a CLI switch can tell a
 * stored option from an absent one. A legacy `reviewerWorkspaceWrite` field maps to its recorded
 * mode.
 * @throws {RoleError} when a present field is not one of the three modes
 */
export function heldReviewerSandbox(state) {
  if (state.reviewerSandbox === undefined && state.reviewerWorkspaceWrite === undefined) {
    return null;
  }
  const mode = recordedReviewerSandbox(state.reviewerSandbox, state.reviewerWorkspaceWrite);
  if (mode === null) {
    throw new RoleError(
      `State file field reviewerSandbox must be one of ${REVIEWER_SANDBOX_MODES.join(", ")}, got: ${JSON.stringify(state.reviewerSandbox)}.`,
    );
  }
  return mode;
}

function throwRoleOrchestratorIsolation(isolateRoles) {
  if (!isolateRoles.includes("orchestrator")) return;
  throw new RoleError(
    "--isolate-roles does not accept orchestrator for role dispatch: the interactive parent is not a child process. Accepted roles: worker, reviewer.",
  );
}

/**
 * The normalized isolation list that a state file records. An absent field reads as none; a
 * malformed stored value is refused (ADR 0392).
 * @throws {RoleError} when the stored value is not a normalized role list
 */
export function heldIsolateRoles(state) {
  try {
    const isolateRoles = normalizeStoredIsolateRoles(state.isolateRoles);
    if (isolateRoles.includes("orchestrator")) {
      throw new Error("role state does not accept orchestrator");
    }
    return isolateRoles;
  } catch {
    throw new RoleError(
      `State file field isolateRoles is invalid: ${JSON.stringify(state.isolateRoles)}.`,
    );
  }
}

/**
 * The `--copy-local-path` values of `args` as sorted, unique, root-relative paths.
 * @throws {RoleError} for a path that `normalizeLocalPath` refuses
 */
export function normalizedLocalPaths(args) {
  try {
    return [...new Set(args.copyLocalPaths.map(normalizeLocalPath))].sort();
  } catch (err) {
    throw new RoleError(err.message);
  }
}

/**
 * Refuses an init flag combination that a later call cannot honor. Checks the `--copy-local-path`
 * values and the parent-session requirement.
 * @throws {RoleError} for an invalid copy path, a conflicting copy flag, or a missing required flag
 */
export function validateInitFlags(args, agents = {}) {
  if (args.copyLocalPaths.length > 0) {
    normalizedLocalPaths(args);
    if (args.noCopyLocalFiles) {
      throw new RoleError("--copy-local-path cannot be combined with --no-copy-local-files.");
    }
  }
  // review-only never dispatches the worker, so --worker is optional there.
  const refusal = initRefusal(args, {
    roles: CHILD_ROLE_KINDS,
    requiredRoles: (args.mode ?? "work-first") === "review-only" ? ["reviewer"] : CHILD_ROLE_KINDS,
    isSupportedAgent: (kind) => supportedAgents.has(kind) || Boolean(agents[normalizeAgent(kind)]),
    blankTaskText: 'Init requires --task, for example --task "Implement the change."',
    rolesFirst: false,
    // The parent guard is the hard backstop for the prompt-only parent rule, so an
    // interactive run is never left unguarded by default. The headless `agent-loop`
    // command (no subcommand) is the explicit unguarded path.
    pathRefusal: () =>
      args.parentSession === null
        ? "Init requires --parent-session (the harness session id the parent-edit guard matches)."
        : null,
  });
  if (refusal) {
    throw new RoleError(refusal);
  }
  if (args.workerNoShell) {
    const noShellRefusal = workerNoShellRefusal(args.worker);
    if (noShellRefusal) throw new RoleError(noShellRefusal);
  }
  if (args.workerNoBrowser) {
    const noBrowserRefusal = workerNoBrowserRefusal(args.worker);
    if (noBrowserRefusal) throw new RoleError(noBrowserRefusal);
  }
  if (args.isolateRoles.length > 0) {
    throwRoleOrchestratorIsolation(args.isolateRoles);
    const isolateRefusal = isolateRolesRefusal(args.isolateRoles, {
      worker: args.worker,
      reviewer: args.reviewer,
    });
    if (isolateRefusal) throw new RoleError(isolateRefusal);
  }
}

/**
 * Later calls read configuration from the state file and reject any change.
 * `extend` passes `maxSteps` in `allowed`, because raising it is that operation's
 * purpose. `set-model` passes `roleModel`, and `declare-pr` passes `pr`.
 * `set-model` also passes `reviewerCli`: it allows the reviewer kind and effort to change only
 * when the call names a different reviewer CLI.
 */
export function rejectInitFlagChanges(args, state, allowed = []) {
  // The command is compared by digest, so the refusal never prints a stored value.
  if (args.testCmd !== null && sha256(args.testCmd) !== (state.testCmdSha256 ?? null)) {
    throw new RoleError(
      `--test-cmd cannot be changed after init (state holds: ${state.testCmdSha256 ? "a different command" : "null"}).`,
    );
  }
  // The mode is fixed at init, so a later call cannot widen or narrow the reviewer sandbox. Omitting
  // the flag is not a change: the stored value governs (ADR 0038). The stored value is read on every
  // later call, so a damaged field is refused here, before any operation acts on the state.
  // `abort` passes `reviewerSandbox` in `allowed`: it runs no reviewer turn, so a damaged field must
  // not block the only route to a terminal lifecycle. It then compares the flag only when the field
  // is valid.
  let heldSandbox;
  try {
    heldSandbox = storedReviewerSandbox(state);
  } catch (err) {
    if (!allowed.includes("reviewerSandbox")) throw err;
  }
  if (
    heldSandbox !== undefined &&
    args.reviewerSandbox !== null &&
    args.reviewerSandbox !== heldSandbox
  ) {
    throw new RoleError(
      `--reviewer-sandbox cannot be changed after init (state holds: ${heldSandbox}).`,
    );
  }
  // A legacy markdown or absent format is refused by storedReportFormat, except on finish and
  // abort, which pass `reportFormat` in `allowed` and read stored fields only. Any other
  // invalid stored value is refused on every operation.
  let heldReportFormat;
  try {
    heldReportFormat = storedReportFormat(state);
  } catch (err) {
    if (!allowed.includes("reportFormat") || !isLegacyStoredFormat(state)) throw err;
  }
  if (
    heldReportFormat !== undefined &&
    args.reportFormat !== null &&
    args.reportFormat !== heldReportFormat
  ) {
    throw new RoleError(
      `--report-format cannot be changed after init (state holds: ${heldReportFormat}).`,
    );
  }
  // A task file is read only at init, so a later call never holds it as `task`.
  if (args.taskFile !== null) {
    throw new RoleError(
      `--task-file cannot be changed after init (state holds: ${JSON.stringify(state.task ?? null)}).`,
    );
  }
  // The limit is fixed at init. `abort` runs no turn, so it reads the field only for a named flag.
  if (args.contextLimitTokens !== null) {
    const held = storedContextLimit(state).tokens;
    if (args.contextLimitTokens !== held) {
      throw new RoleError(
        `--context-limit-tokens cannot be changed after init (state holds: ${JSON.stringify(held)}).`,
      );
    }
  }
  const provided = [];
  for (const flag of INIT_FIELDS) {
    if (allowed.includes(flag)) {
      continue;
    }
    const isGiven = flag === "timeout" ? args.timeoutProvided : args[flag] !== null;
    if (isGiven) {
      provided.push([flag, args[flag], state[flag]]);
    }
  }
  // The shell policy is fixed at init, so a later call cannot turn it on. An absent field counts as
  // off, which a state written before the flag existed also reads as.
  if (args.workerNoShell && state.workerNoShell !== true) {
    throw new RoleError(
      `--worker-no-shell cannot be changed after init (state holds: ${JSON.stringify(state.workerNoShell ?? null)}).`,
    );
  }
  // The browser policy is fixed at init too, so a later call cannot turn it on. An absent field
  // counts as off, which a state written before the flag existed also reads as.
  if (args.workerNoBrowser && state.workerNoBrowser !== true) {
    throw new RoleError(
      `--worker-no-browser cannot be changed after init (state holds: ${JSON.stringify(state.workerNoBrowser ?? null)}).`,
    );
  }
  // The isolation list is fixed at init. An omitted later flag keeps it; another list is refused.
  // A damaged field is refused here, except when `abort` passes `isolateRoles` in `allowed`, so
  // abort remains the route to a terminal lifecycle. The flag compares only when the field is valid.
  let heldIsolate;
  try {
    heldIsolate = heldIsolateRoles(state);
  } catch (err) {
    if (!allowed.includes("isolateRoles")) throw err;
  }
  throwRoleOrchestratorIsolation(args.isolateRoles);
  if (
    heldIsolate !== undefined &&
    args.isolateRoles.length > 0 &&
    JSON.stringify(args.isolateRoles) !== JSON.stringify(heldIsolate)
  ) {
    throw new RoleError(
      `--isolate-roles cannot be changed after init (state holds: ${JSON.stringify(heldIsolate)}).`,
    );
  }
  // The copy runs once at init, so a later call cannot turn it off. A state file
  // written before the field copied nothing, so its absent value counts as on
  // only for this comparison.
  if (args.noCopyLocalFiles && (state.copyLocalFiles ?? true) !== false) {
    throw new RoleError(
      `--no-copy-local-files cannot be changed after init (state holds: ${JSON.stringify(state.copyLocalFiles ?? null)}).`,
    );
  }
  // The paths are fixed at init, like the opt-out. A later call that names any must name the
  // stored set.
  if (args.copyLocalPaths.length > 0) {
    const held = state.copyLocalPaths ?? [];
    if (JSON.stringify(normalizedLocalPaths(args)) !== JSON.stringify(held)) {
      throw new RoleError(
        `--copy-local-path cannot be changed after init (state holds: ${JSON.stringify(held)}).`,
      );
    }
  }
  // A CLI change names the reviewer CLI. Only that path may change the reviewer kind, and its
  // effort moves only with that kind. A call that names the stored kind keeps the init check.
  const reviewerKindChange =
    args.reviewer !== null &&
    normalizeAgent(args.reviewer) !== (state.roles?.reviewer?.kind ?? null);
  // A worker CLI change follows the same rule. A changed CLI clears an omitted effort.
  const workerKindChange =
    args.worker !== null && normalizeAgent(args.worker) !== (state.roles?.worker?.kind ?? null);
  for (const roleName of CHILD_ROLE_KINDS) {
    for (const [flag, path] of [
      [roleName, "kind"],
      [`${roleName}Model`, "model"],
      [`${roleName}Effort`, "effort"],
    ]) {
      const value = args[flag];
      if (path === "model" && allowed.includes("roleModel")) {
        continue;
      }
      if (
        roleName === "reviewer" &&
        allowed.includes("reviewerCli") &&
        ((path === "kind" && args.reviewer !== null) || (path === "effort" && reviewerKindChange))
      ) {
        continue;
      }
      if (
        roleName === "worker" &&
        allowed.includes("workerCli") &&
        ((path === "kind" && args.worker !== null) || (path === "effort" && workerKindChange))
      ) {
        continue;
      }
      if (value !== null) {
        // Only the role kind is normalized (`antigravity` -> `agy`); model and
        // effort are opaque pass-through strings compared verbatim. A role the
        // init left unset (null) compares as null, so any supplied value is a
        // change.
        const comparable = flag === roleName ? normalizeAgent(value) : value;
        provided.push([flag, comparable, state.roles[roleName]?.[path] ?? null]);
      }
    }
  }
  for (const [flag, value, existing] of provided) {
    if (value !== existing) {
      const flagText = ROLE_FLAG_BY_OPTION[flag] ?? `--${kebab(flag)}`;
      const effortRole =
        flag === "workerEffort" ? "worker" : flag === "reviewerEffort" ? "reviewer" : null;
      if (
        effortRole !== null &&
        allowed.includes("roleModel") &&
        state.roles?.[effortRole]?.kind === "opencode" &&
        (args[effortRole] === null || normalizeAgent(args[effortRole]) === "opencode")
      ) {
        const roleModel = args[`${effortRole}Model`];
        if (roleModel !== null) {
          const baseModel = roleModel.split("#")[0];
          if (existing !== null && existing !== undefined) {
            if (roleModel.includes("#")) {
              throw new RoleError(
                `${flagText} cannot be changed after init (state holds: ${JSON.stringify(existing)}). The stored effort ${JSON.stringify(existing)} stays and the variant model "${roleModel}" is refused. Omit --${effortRole}-effort and pass --${effortRole}-model "${baseModel}" to change the model on the same CLI.`,
              );
            }
            throw new RoleError(
              `${flagText} cannot be changed after init (state holds: ${JSON.stringify(existing)}). The stored effort ${JSON.stringify(existing)} stays and applies to the new model, so omit --${effortRole}-effort and pass --${effortRole}-model "${roleModel}". A model with a variant is refused.`,
            );
          }
          if (roleModel.includes("#")) {
            throw new RoleError(
              `${flagText} cannot be changed after init (state holds: null). The model "${roleModel}" already contains a variant and cannot be combined with --${effortRole}-effort. Omit --${effortRole}-effort and pass --${effortRole}-model "${roleModel}" to apply the variant on the same OpenCode CLI.`,
            );
          }
          throw new RoleError(
            `${flagText} cannot be changed after init (state holds: null). To apply effort ${JSON.stringify(value)} on the same OpenCode CLI, omit --${effortRole}-effort and pass --${effortRole}-model "${roleModel}#${value}".`,
          );
        }
      }
      throw new RoleError(
        `${flagText} cannot be changed after init (state holds: ${JSON.stringify(existing ?? null)}).`,
      );
    }
  }
}

function kebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const ROLE_NAMES = new Set(CHILD_ROLE_KINDS);
const ROLE_FLAGS = roleFlags(CHILD_ROLE_KINDS);

/**
 * Parses `agent-loop role [<operation>] [flags]`, where `operations` is the caller's operation
 * table in default-first order. Reuses the flag reading rules of the headless CLI. The OpenCode
 * validation runs later through `validateInitFlags`. Semantics that depend on the state file (init
 * detection, change rejection) are checked at execution time, not parse time.
 */
export function parseRoleArgsWithOperations(argv, operations) {
  const names = operations.map((operation) => operation.name);
  const args = {
    operation: names[0],
    cwd: process.cwd(),
    cwds: [],
    base: null,
    providedFlags: [],
    role: null,
    task: null,
    taskFile: null,
    mode: null,
    parentSession: null,
    worker: null,
    workerModel: null,
    workerEffort: null,
    reviewer: null,
    reviewerModel: null,
    reviewerEffort: null,
    maxSteps: null,
    timeout: null,
    promptFile: null,
    transcript: null,
    resumeInterrupted: false,
    noCopyLocalFiles: false,
    copyLocalPaths: [],
    localPath: null,
    reason: null,
    requireAccept: false,
    requireCi: null,
    compareHead: null,
    pr: null,
    all: false,
    expect: [],
    head: null,
    outcomeRules: null,
    testCmd: null,
    testCmdTimeout: null,
    reviewerSandbox: null,
    reportFormat: null,
    sessionPromptBytes: null,
    contextLimitTokens: null,
    workerNoShell: false,
    workerNoBrowser: false,
    isolateRoles: [],
    userApproved: false,
    verbose: false,
    timeoutProvided: false,
    help: false,
  };

  let index = 0;
  if (argv.length > 0 && names.includes(argv[0])) {
    args.operation = argv[0];
    index = 1;
  }

  parseFlags(argv, args, {
    start: index,
    roleFlagMap: ROLE_FLAGS,
    onFlag: (arg, readInline) => {
      switch (arg) {
        case "--role":
          args.role = readInline(arg);
          if (!ROLE_NAMES.has(args.role)) {
            throw new RoleError(`--role must be worker or reviewer, got: ${args.role}`);
          }
          return true;

        case "--parent-session":
          args.parentSession = readInline(arg);
          return true;

        case "--base":
          args.base = readInline(arg);
          return true;

        case "--prompt-file":
          args.promptFile = resolve(readInline(arg));
          return true;

        case "--resume-interrupted":
          args.resumeInterrupted = true;
          return true;

        case "--all":
          args.all = true;
          return true;

        case "--expect": {
          const name = readInline(arg).trim();
          if (name === "") {
            throw new RoleError("--expect needs a non-empty check name.");
          }
          args.expect.push(name);
          return true;
        }

        case "--head":
          args.head = readInline(arg);
          if (!isFullSha(args.head)) {
            throw new RoleError(
              `--head must be a full lowercase commit SHA of 40 or 64 hex digits, got: ${args.head}`,
            );
          }
          return true;

        case "--outcome-rules":
          args.outcomeRules = parseOutcomeRules(readInline(arg));
          if (args.outcomeRules === null) {
            throw new RoleError("--outcome-rules needs <gate|compare>:<waits>:<all|none>.");
          }
          return true;

        case "--worker-no-shell":
          args.workerNoShell = true;
          return true;

        case "--worker-no-browser":
          args.workerNoBrowser = true;
          return true;

        case "--isolate-roles":
          args.isolateRoles = parseIsolateRoles(readInline(arg, false, true), {
            error: (message) => new RoleError(message),
          });
          return true;

        case "--user-approved":
          args.userApproved = true;
          return true;

        case "--no-copy-local-files":
          args.noCopyLocalFiles = true;
          return true;

        case "--copy-local-path":
          args.copyLocalPaths.push(readInline(arg));
          return true;

        case "--path":
          args.localPath = readInline(arg);
          return true;

        case "--reason":
          args.reason = readInline(arg);
          return true;

        case "--help":
        case "-h":
          args.help = true;
          return true;

        default:
          return false;
      }
    },
  });

  if (args.task !== null && args.taskFile !== null) {
    throw new RoleError(TASK_SOURCE_CONFLICT);
  }

  return args;
}

/**
 * Rejects each flag that belongs to another operation. `--role` is for dispatch, and `--reason` is
 * for abort. `--all`, `--expect`, and `--head` are for wait-checks, and `--compare-head`,
 * `--require-accept`, and `--require-ci` are for finish. It also refuses `--expect` without `--all`
 * on wait-checks. The checks run in a fixed order, and abort's missing `--reason` is reported before
 * a finish gate, so each refusal keeps its error text.
 */
export function rejectMisplacedFlags(args, operation) {
  if (operation !== "dispatch" && args.role !== null) {
    throw new RoleError("--role is only valid for dispatch.");
  }
  if (operation !== "abort" && args.reason !== null) {
    throw new RoleError("--reason is only valid for abort.");
  }
  if (operation === "abort" && args.reason === null) {
    throw new RoleError("abort requires --reason.");
  }
  if (operation !== "wait-checks" && args.all) {
    throw new RoleError("--all is only valid for wait-checks.");
  }
  if (operation !== "wait-checks" && args.expect.length > 0) {
    throw new RoleError("--expect is only valid for wait-checks.");
  }
  if (operation === "wait-checks" && args.expect.length > 0 && !args.all) {
    throw new RoleError(
      "--expect needs --all: the required wait already waits on each required check.",
    );
  }
  if (operation !== "wait-checks" && args.head !== null) {
    throw new RoleError("--head is only valid for wait-checks.");
  }
  if (operation !== "wait-checks" && args.outcomeRules !== null) {
    throw new RoleError("--outcome-rules is only valid for wait-checks.");
  }
  if (operation !== "finish" && args.compareHead !== null) {
    throw new RoleError(`--compare-head is only valid for finish, not ${operation}.`);
  }
  if (operation !== "finish" && (args.requireAccept || args.requireCi !== null)) {
    throw new RoleError(
      `--require-accept and --require-ci are only valid for finish, not ${operation}.`,
    );
  }
  if (operation !== "refresh-local" && args.localPath !== null) {
    throw new RoleError(`--path is only valid for refresh-local, not ${operation}.`);
  }
  if (operation !== "overlap" && args.base !== null) {
    throw new RoleError(`--base is only valid for overlap, not ${operation}.`);
  }
  if (operation !== "set-model" && args.userApproved) {
    throw new RoleError("--user-approved is only valid for set-model.");
  }
  if (operation === "set-model" && args.userApproved && args.reviewerModel !== null) {
    throw new RoleError("--user-approved is only valid with --worker-model.");
  }
  if (operation === "overlap") {
    const allowed = new Set(["--cwd", "--base", "--verbose", "--help", "-h"]);
    for (const flag of args.providedFlags ?? []) {
      if (!allowed.has(flag)) throw new RoleError(`${flag} is not valid for overlap.`);
    }
  }
}
