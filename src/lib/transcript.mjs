import { randomUUID } from "node:crypto";
import { writeFileAtomic, writeFileAtomicSync } from "./atomic-write.mjs";
import { readableErrorText, readProp, redactedText } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn, logWarnFull } from "./log.mjs";
import {
  isInsideByIdentity,
  removeSessionRecord,
  sessionRecordPath,
  writeSessionRecord,
} from "./session-record.mjs";
import { boundedWarnings } from "./run-warnings.mjs";
import { SIGINT_MESSAGE } from "./sigint.mjs";
import { workTreeRoot } from "./snapshot.mjs";
import { redactAndClean, redactJsonReplacer } from "./redact.mjs";

/**
 * Owns the transcript data and every write of it: the file, the force-exit write, and the
 * pre-spawn session record. The `data` object is mutated by the caller to record the outcome.
 */
export function createTranscriptWriter({ options, roles, events, reviewerSandbox, signal }) {
  // The mode is recorded only when the run named one, so a mode-free transcript holds no mode
  // field, and a consumer of that file sees no field the flag introduced.
  const transcriptData = {
    task: options.task,
    cwd: options.cwd,
    options: {
      maxSteps: options.maxSteps,
      timeout: options.timeout,
      requireAccept: options.requireAccept,
      pr: options.pr,
      requireCi: options.requireCi,
      ...(options.compareHead === null ? {} : { compareHead: options.compareHead }),
      ...(options.testCmd === null
        ? {}
        : {
            testCmd: redactAndClean(options.testCmd),
            testCmdTimeout: options.testCmdTimeout,
          }),
      ...(reviewerSandbox === null ? {} : { reviewerSandbox }),
      ...(options.reportFormat == null ? {} : { reportFormat: options.reportFormat }),
      ...(options.mode === null ? {} : { mode: options.mode }),
      ...(options.workerNoShell ? { workerNoShell: true } : {}),
      ...(options.workerNoBrowser ? { workerNoBrowser: true } : {}),
      ...(options.isolateRoles?.length ? { isolateRoles: options.isolateRoles } : {}),
      ...(options.sessionPromptBytes === null
        ? {}
        : { sessionPromptBytes: options.sessionPromptBytes }),
      ...(options.continueFrom ? { continueFrom: options.continueFrom } : {}),
      ...(options.copyLocalFiles ? {} : { copyLocalFiles: false }),
    },
    roles,
    events,
    exitCode: 1,
    error: null,
    warnings: [],
  };

  // The pre-assigned session id of the turn that is running, with the mark that no CLI output
  // confirmed it. It exists only in the written record, never on the role state, so the adapter
  // alone decides what a failed turn keeps. Cleared when the CLI call ends.
  let pendingSession = null;

  // The digest of the transcript file that this run wrote last. A session record binds to it.
  let transcriptDigest = null;

  // Set by the forced write. It ends every asynchronous write of the file that has not renamed.
  let forced = false;

  // A transcript inside the work tree takes no write during a run, so a killed run can leave an
  // earlier one. It therefore holds no reviewed baseline (ADR 0416).
  const savedRoles = () => {
    if (saveMode === "file" || !roles.reviewer?.reviewedBaseline) return roles;
    const { reviewedBaseline: _baseline, ...reviewer } = roles.reviewer;
    return { ...roles, reviewer };
  };

  const transcriptText = () => {
    const bounded = boundedWarnings(transcriptData.warnings);
    const base = {
      ...transcriptData,
      roles: savedRoles(),
      warnings: bounded.warnings,
      warningsOverflow: bounded.warningsOverflow,
    };
    const { role, id } = pendingSession ?? {};
    const data = pendingSession
      ? {
          ...base,
          roles: {
            ...base.roles,
            [role]: { ...base.roles[role], sessionId: id, sessionUnconfirmed: true },
          },
        }
      : base;
    return JSON.stringify(data, redactJsonReplacer, 2);
  };

  // A transcript write supersedes the session record of the file, so it removes the record.
  const writeTranscript = async ({ strict = false } = {}) => {
    if (!options.transcript) return;
    try {
      const text = transcriptText();
      // Atomic, because the file can be the --continue-from source: a crash or a
      // failed write must leave the earlier record whole.
      const written = await writeFileAtomic(options.transcript, text, {
        superseded: () => forced,
      });
      // A skipped write leaves the forced content, so no digest or record change follows.
      if (written === false) return;
      transcriptDigest = sha256(text);
      await removeSessionRecord(options.transcript);
    } catch (err) {
      if (strict) throw err;
      logWarnFull(
        redactedText(
          `Failed to write transcript to ${options.transcript}: ${redactedText(readProp(err, "message"))}`,
        ),
      );
    }
  };

  // A second SIGINT writes the transcript as the run holds it, with exit 130. The write is
  // synchronous and skips the session-record removal, which is async (ADR 0033). No earlier or
  // later asynchronous write replaces its content (ADR 0345).
  const writeOnForceExit = () => {
    if (!options.transcript) return;
    transcriptData.exitCode = 130;
    transcriptData.error = SIGINT_MESSAGE;
    delete transcriptData.errorPaths;
    forced = true;
    writeFileAtomicSync(options.transcript, transcriptText());
  };

  // The orchestrator and the reviewer run under the mutation check, which covers the whole Git work
  // tree, not only --cwd, so a transcript inside that tree cannot be written during their turn. Their
  // pre-spawn save then goes to a session record outside the tree, and --continue-from reads it
  // (ADR 0027). The mode is "file" (write the transcript), "record" (write the record), or "none"
  // (no safe place: a root that cannot be read, or a record location inside the tree).
  const runNonce = randomUUID();
  let saveMode = "file";
  const chooseSaveMode = async () => {
    try {
      const root = await workTreeRoot(options.cwd, { signal });
      if (!(await isInsideByIdentity(root, options.transcript))) return saveMode;
      saveMode = (await isInsideByIdentity(root, await sessionRecordPath(options.transcript)))
        ? "none"
        : "record";
      if (saveMode === "record") transcriptData.runNonce = runNonce;
    } catch (err) {
      // A cancel ends the run as canceled, and the caller's catch keeps exit 130.
      if (readProp(err, "isCanceled")) throw err;
      saveMode = "none";
    }
    return saveMode;
  };
  const onSessionAssigned = async (role, id) => {
    if (role === "worker" || saveMode === "file") {
      pendingSession = id ? { role, id } : null;
      await writeTranscript();
      return;
    }
    // A withdrawn id leaves the transcript as it is, which holds no id for the role.
    if (!id) {
      await removeSessionRecord(options.transcript);
      return;
    }
    if (saveMode === "record" && transcriptDigest !== null) {
      try {
        await writeSessionRecord(options.transcript, {
          cwd: options.cwd,
          runNonce,
          transcriptSha256: transcriptDigest,
          role,
          sessionId: id,
          pendingFullRules: roles[role]?.pendingFullRules === true,
          compactedInstructionsPending: roles[role]?.compactedInstructionsPending === true,
          sessionPromptBytes: roles[role]?.sessionPromptBytes,
        });
        return;
      } catch (err) {
        logWarn(`${role}: the session record was not written: ${readableErrorText(err)}`);
      }
    }
    logWarn(
      `${role}: the session id is not saved before the turn, because --transcript is inside the work tree and no record location outside it is usable.`,
    );
  };

  // A turn boundary: a worker turn, or a reviewer turn that drops a stale baseline. Only a transcript outside the work tree takes a write here, so no
  // mutation check or reviewed state sees one (ADR 0027, ADR 0370).
  const writeAtWorkerBoundary = async () => {
    if (saveMode === "file") await writeTranscript();
  };

  return {
    data: transcriptData,
    writeTranscript,
    writeAtWorkerBoundary,
    writeOnForceExit,
    chooseSaveMode,
    onSessionAssigned,
    setStartupFileGuard: (value) => {
      if (value) transcriptData.startupFileGuard = value;
      else delete transcriptData.startupFileGuard;
    },
    clearPendingSession: () => {
      pendingSession = null;
    },
  };
}
