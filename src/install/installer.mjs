// `agent-loop install` / `agent-loop uninstall`. User-scope only: each
// harness gets its entry point and its guard, rendered from the shipped
// templates against the installed package. The manifest records one baseline
// per target; a second install is a no-op, an upgrade replaces only the
// recorded entry, and uninstall restores the pre-install bytes when the file is
// unchanged since install. Guards are applied before entry points, and a failed
// write persists the manifest for the writes that completed and keeps the
// previous record for every target it did not complete, so uninstall can recover
// a partial install or an interrupted upgrade. An exclusive lock
// beside `<home>/.agent-loops` serializes install and uninstall, so concurrent
// read-modify-write of the manifest cannot drop a record, whatever the temp
// root of each process.
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { readableErrorText } from "../lib/error-message.mjs";
import { logDebug, logWarn, logWarnFull } from "../lib/log.mjs";
import { withStateLock } from "../lib/state-lock.mjs";
import {
  backupPathFor,
  ensureDir,
  fileMode,
  pruneEmptyDirs,
  readTextOrNull,
  removeFileQuiet,
  writeTextAtomic,
} from "./fsutil.mjs";
import { sha256 } from "../lib/hash.mjs";
import { HARNESS_ORDER } from "../lib/harnesses.mjs";
import { buildTargets, opencodeRootRefusal } from "./targets.mjs";
import { installRefusal } from "./package-root.mjs";
import { isVersionNamedPnpmStoreEntry } from "./stable-root.mjs";
import {
  manifestLockFile,
  manifestPath,
  readManifest,
  removeManifest,
  resolveHome,
  writeManifest,
} from "./manifest.mjs";
import {
  findEntryIndex,
  insertEntry,
  manualSnippet,
  missingLocatorIndex,
  parseSettings,
  pruneEmptyLocator,
  removeEntry,
  replaceEntry,
  serializeSettings,
  validateLocator,
} from "./settings.mjs";

function planBackup(target, previous, current) {
  const existedBefore = previous ? previous.existedBefore : current !== null;
  const backupPath = previous?.backupPath ?? null;
  const backup =
    existedBefore && !backupPath && current !== null
      ? { path: backupPathFor(target.path), content: current }
      : null;
  return { existedBefore, backupPath, backup };
}

async function planFileWrite(target, previous) {
  const current = await readTextOrNull(target.path);
  const currentSha = current === null ? null : sha256(current);
  const desiredSha = sha256(target.content);

  if (previous && currentSha !== null && currentSha !== previous.shaAfter) {
    if (currentSha === desiredSha) {
      return { kind: "file", action: "noop", path: target.path, record: previous };
    }
    return {
      kind: "file",
      action: "skip",
      path: target.path,
      detail: "owned file changed since install; left unchanged",
      record: previous,
    };
  }

  if (currentSha === desiredSha) {
    const record = previous ?? {
      kind: "file",
      path: target.path,
      existedBefore: current !== null,
      shaBefore: currentSha,
      shaAfter: desiredSha,
      backupPath: null,
    };
    return { kind: "file", action: "noop", path: target.path, record };
  }

  const { existedBefore, backupPath, backup } = planBackup(target, previous, current);
  return {
    kind: "file",
    action: existedBefore ? "update" : "create",
    path: target.path,
    content: target.content,
    backup,
    record: {
      kind: "file",
      path: target.path,
      existedBefore,
      shaBefore: previous ? previous.shaBefore : currentSha,
      shaAfter: desiredSha,
      backupPath: backup ? backup.path : backupPath,
    },
  };
}

async function planSettingsWrite(target, previous) {
  const current = await readTextOrNull(target.path);
  const currentSha = current === null ? null : sha256(current);
  const snippet = manualSnippet(target.path, target.locator, target.entry);

  let settings;
  try {
    settings = current === null ? {} : parseSettings(current, target.path);
  } catch (err) {
    return {
      kind: "settings",
      action: "refuse",
      path: target.path,
      detail: readableErrorText(err),
      snippet,
    };
  }

  const shape = validateLocator(settings, target.locator);
  if (!shape.ok) {
    return {
      kind: "settings",
      action: "refuse",
      path: target.path,
      detail: `settings file has an unexpected shape: ${shape.reason}`,
      snippet,
    };
  }

  let createdFrom = previous?.createdFrom;
  if (previous) {
    if (findEntryIndex(settings, previous.locator, previous.entry) === -1) {
      return {
        kind: "settings",
        action: "skip",
        path: target.path,
        detail: "recorded entry not found; the user changed or removed it",
        snippet,
        record: previous,
      };
    }
    replaceEntry(settings, target.locator, previous.entry, target.entry);
  } else {
    createdFrom = missingLocatorIndex(settings, target.locator);
    const result = insertEntry(settings, target.locator, target.entry);
    if (result.status === "conflict") {
      return {
        kind: "settings",
        action: "skip",
        path: target.path,
        detail: "the named hook group already exists with different content",
        snippet,
      };
    }
    if (result.status === "duplicate") {
      // The exact guard entry is already present but unowned. The guard is
      // installed, so do not block the entry point; leave the entry unrecorded
      // and uninstall never removes it.
      return {
        kind: "settings",
        action: "noop",
        path: target.path,
        detail: "an identical guard entry is already present; left unowned",
      };
    }
  }

  const text = serializeSettings(settings, current);
  const desiredSha = sha256(text);

  if (currentSha === desiredSha) {
    // No write: the current bytes already carry the desired entry. Keep the
    // previous record, because its post-install hash may not match a file the
    // user edited since install; advancing the hash would make uninstall treat
    // those edits as installer-owned and restore the backup over them.
    return {
      kind: "settings",
      action: "noop",
      path: target.path,
      record: previous ?? undefined,
    };
  }

  const { existedBefore, backupPath, backup } = planBackup(target, previous, current);
  // A write that starts from bytes other than the recorded post-install hash
  // includes user edits. Mark the record so uninstall removes only the entry
  // instead of restoring the backup over them.
  const userEdited =
    Boolean(previous && previous.shaAfter !== currentSha) || Boolean(previous?.userEdited);
  const record = {
    kind: "settings",
    path: target.path,
    locator: target.locator,
    entry: target.entry,
    existedBefore,
    shaBefore: previous ? previous.shaBefore : currentSha,
    shaAfter: desiredSha,
    backupPath: backup ? backup.path : backupPath,
    userEdited,
    createdFrom: createdFrom ?? 0,
  };

  return {
    kind: "settings",
    action: existedBefore ? "update" : "create",
    path: target.path,
    content: text,
    backup,
    record,
  };
}

async function applyWrite(plan, { dryRun, dirs, write }) {
  if (!plan.content) {
    return;
  }
  logDebug(`${dryRun ? "would write" : "write"} ${plan.kind} target ${plan.path}`);
  if (dryRun) {
    return;
  }
  await ensureDir(dirname(plan.path), dirs);
  if (plan.backup) {
    const mode = (await fileMode(plan.path)) ?? undefined;
    await write(plan.backup.path, plan.backup.content, { mode });
  }
  try {
    await write(plan.path, plan.content);
  } catch (err) {
    // The target kept its original bytes, so the backup just written is
    // unneeded. Remove it before the error propagates. A cleanup failure
    // becomes a warning and never replaces the write error.
    if (plan.backup) {
      await removeFileQuiet(plan.backup.path).catch((cleanupErr) => {
        logWarnFull(
          `could not remove the backup after a failed write (${readableErrorText(cleanupErr)}). ` +
            `Remove the backup file by hand: ${plan.backup.path}`,
        );
      });
    }
    throw err;
  }
}

function report(harness, plan) {
  return {
    harness,
    kind: plan.kind,
    action: plan.action,
    path: plan.path,
    ...(plan.detail ? { detail: plan.detail } : {}),
    ...(plan.snippet ? { snippet: plan.snippet } : {}),
  };
}

/**
 * Adds the previous record for every target without a record yet. A failed
 * install leaves the bytes those targets held before, so uninstall must keep
 * owning them.
 */
function sameInstallPath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function keepPriorRecords(records, targets, priorRecords) {
  for (const target of targets) {
    if (records.some((record) => sameInstallPath(record.path, target.path))) {
      continue;
    }
    const prior = priorRecords?.find((record) => sameInstallPath(record.path, target.path));
    if (prior) {
      records.push(prior);
    }
  }
}

function withManifestLock(home, fn) {
  logDebug(`taking the install manifest lock at ${manifestLockFile(home)}`);
  return withStateLock(manifestLockFile(home), fn, {
    label: "The install manifest",
    noun: "install manifest",
  });
}

/**
 * Installs one or more harnesses at user scope under the manifest lock. A dry
 * run takes no lock and writes nothing.
 * @param {object} options
 * @param {string[]} options.harnesses Harnesses to install.
 * @param {string} options.packageRoot Package root that the targets render against. Required.
 * @param {string} [options.home] Install home. Defaults to `resolveHome()`.
 * @param {string} [options.copilotHome] Copilot home. Defaults to `COPILOT_HOME`.
 * @param {string} [options.xdgConfigHome] XDG config home used for Muse. Defaults to `XDG_CONFIG_HOME`.
 * @param {boolean} [options.dryRun] Plan and report with no lock and no write.
 * @param {NodeJS.Platform} [options.platform] Platform of the OpenCode root refusal only; the
 * targets render for the host. Defaults to the host.
 * @param {(path: string, content: string, options?: {mode?: number}) => Promise<void>} [options.write]
 * Replaces the target and backup writes only. The uninstall restore writes and the manifest
 * write always use the real filesystem.
 * @returns {Promise<Array<{harness: string, kind: string, action: string, path: string, detail?: string, snippet?: string}>>}
 */
export async function install(options = {}) {
  const home = options.home ?? resolveHome();
  const refusal =
    installRefusal(options.packageRoot) ??
    (options.harnesses.includes("opencode")
      ? opencodeRootRefusal(options.packageRoot, options.platform)
      : null);
  if (refusal) throw new Error(refusal);
  const resolved = { ...options, home };
  if (options.dryRun) {
    return runInstall(resolved);
  }
  return withManifestLock(home, () => runInstall(resolved));
}

/** Plans every file and settings write of one harness, with no write. */
async function planHarness(harness, previous, { home, packageRoot, copilotHome, xdgConfigHome }) {
  const targets = await buildTargets(harness, {
    home,
    packageRoot,
    copilotHome,
    xdgConfigHome,
  });
  const entry = {
    harness,
    previous,
    dirs: new Set(previous?.dirs ?? []),
    files: [],
    settings: [],
    notes: targets.notes,
  };
  for (const file of targets.files) {
    const prior =
      previous?.files?.find((record) => sameInstallPath(record.path, file.path)) ?? null;
    entry.files.push({ path: file.path, prior, plan: await planFileWrite(file, prior) });
  }
  for (const target of targets.settings) {
    const prior =
      previous?.settings?.find((record) => sameInstallPath(record.path, target.path)) ?? null;
    const plan = await planSettingsWrite(target, prior);
    entry.settings.push({ path: target.path, prior, plan });
  }
  // A previous target that this install does not include, for example after a changed
  // XDG_CONFIG_HOME or COPILOT_HOME, stays recorded so uninstall still restores or removes it.
  entry.carry = {
    files: (previous?.files ?? []).filter(
      (record) => !entry.files.some(({ path }) => sameInstallPath(path, record.path)),
    ),
    settings: (previous?.settings ?? []).filter(
      (record) => !entry.settings.some(({ path }) => sameInstallPath(path, record.path)),
    ),
  };

  // No harness installs an entry point without its guard. When a settings
  // target cannot be merged (a conflicting key, or a recorded entry the user
  // removed), leave every entry-point file for that harness unchanged.
  const guardBlocked = entry.settings.some(
    ({ plan }) => plan.action === "skip" || plan.action === "refuse",
  );
  if (guardBlocked) {
    entry.files = entry.files.map(({ path, prior }) => ({
      path,
      prior,
      plan: {
        kind: "file",
        action: "skip",
        path,
        detail: "guard settings were not installed; entry point left unchanged",
        record: prior ?? undefined,
      },
    }));
  }
  return entry;
}

/** The note reports of the planned harnesses; a dry run keeps only the notes that mark themselves for it. */
function noteReports(plans, dryRun) {
  const reports = [];
  // Codex notes precede Claude notes whatever order the harnesses were selected in.
  for (const harness of [...HARNESS_ORDER].reverse()) {
    const planned = plans.find((entry) => entry.harness === harness);
    for (const note of planned?.notes ?? []) {
      if (dryRun && !note.dryRun) {
        continue;
      }
      reports.push({
        harness,
        kind: "settings",
        action: "note",
        path: note.path,
        detail: note.detail,
      });
    }
  }
  return reports;
}

/** Runs the install once the caller owns the manifest lock, or for a dry run. */
async function runInstall({
  harnesses,
  home,
  packageRoot,
  copilotHome = process.env.COPILOT_HOME,
  xdgConfigHome = process.env.XDG_CONFIG_HOME,
  dryRun = false,
  write = writeTextAtomic,
} = {}) {
  const manifest = await readManifest(home);
  const plans = [];
  let refusal = null;

  // Plan every write before any write. An unparseable settings file stops the
  // command with no write at all.
  for (const harness of harnesses) {
    const entry = await planHarness(harness, manifest.harnesses[harness] ?? null, {
      home,
      packageRoot,
      copilotHome,
      xdgConfigHome,
    });
    for (const { plan } of entry.settings) {
      if (plan.action === "refuse" && !refusal) {
        refusal = plan;
      }
    }
    plans.push(entry);
  }

  if (refusal && !dryRun) {
    const error = new Error(refusal.detail);
    error.path = refusal.path;
    error.snippet = refusal.snippet;
    throw error;
  }

  // A refused install writes nothing, so it gets no fallback warning. A write that
  // fails after this point can still leave files with the version-named path.
  if (!refusal && isVersionNamedPnpmStoreEntry(packageRoot)) {
    logWarnFull(
      `${packageRoot} is a version-named pnpm store entry that a pnpm upgrade replaces. ` +
        "Run install again after a pnpm upgrade.",
    );
  }

  const reports = [];
  let active = null;
  try {
    for (const entry of plans) {
      active = entry;
      const record = {
        files: [...(entry.carry?.files ?? [])],
        settings: [...(entry.carry?.settings ?? [])],
        dirs: entry.previous?.dirs ?? [],
      };
      // Record the harness before its first write. A failure mid-harness then
      // still leaves a manifest record that uninstall can act on.
      if (!dryRun) {
        manifest.harnesses[entry.harness] = record;
      }
      // Guard settings first: an entry point never lands without its guard,
      // even when a later write fails.
      for (const kind of ["settings", "files"]) {
        for (const { plan } of entry[kind]) {
          await applyWrite(plan, { dryRun, dirs: entry.dirs, write });
          if (plan.record) {
            record[kind].push(plan.record);
          }
          reports.push(report(entry.harness, plan));
        }
      }
      record.dirs = [...entry.dirs];
      active = null;
    }
  } catch (err) {
    if (!dryRun) {
      // Persist the completed writes before the error propagates, so uninstall
      // restores every file this partial install touched, including the
      // completed writes of earlier harnesses.
      if (active) {
        const record = manifest.harnesses[active.harness];
        if (record) {
          record.dirs = [...active.dirs];
          // A target this install did not complete, including one an upgrade
          // never reached, keeps its previous record so uninstall still owns
          // the bytes the failed install left in place.
          keepPriorRecords(record.settings, active.settings, active.previous?.settings);
          keepPriorRecords(record.files, active.files, active.previous?.files);
        }
      }
      await writeManifest(home, manifest).catch((saveError) => {
        logWarn(
          `install failed and the manifest could not be saved (${readableErrorText(saveError)}); ` +
            "uninstall cannot undo the completed writes",
        );
      });
    }
    throw err;
  }

  reports.push(...noteReports(plans, dryRun));

  if (!dryRun) {
    await writeManifest(home, manifest);
  }
  return reports;
}

function uninstallReport(record, kind, action, detail) {
  const report = { harness: record.harness, kind, action, path: record.path };
  if (detail !== undefined) {
    report.detail = detail;
  }
  return report;
}

async function restoreOrDelete(record, kind, dryRun) {
  if (record.existedBefore) {
    const backupFile = record.backupPath ?? backupPathFor(record.path);
    const backup = await readTextOrNull(backupFile, { notDirIsMissing: true });
    if (backup === null) {
      return uninstallReport(record, kind, "skip", "backup missing; left unchanged");
    }
    logDebug(`${dryRun ? "would restore" : "restore"} ${kind} target ${record.path}`);
    if (!dryRun) {
      await writeTextAtomic(record.path, backup, {
        mode: (await fileMode(backupFile)) ?? undefined,
      });
      await removeFileQuiet(backupFile);
    }
    return uninstallReport(record, kind, "restore");
  }
  logDebug(`${dryRun ? "would delete" : "delete"} ${kind} target ${record.path}`);
  if (!dryRun) {
    await removeFileQuiet(record.path);
  }
  return uninstallReport(record, kind, "delete");
}

async function restoreSettings(record, dryRun) {
  const current = await readTextOrNull(record.path, { notDirIsMissing: true });
  if (current === null) {
    return uninstallReport(record, "settings", "missing");
  }
  const currentSha = sha256(current);

  if (currentSha === record.shaAfter && !record.userEdited) {
    return restoreOrDelete(record, "settings", dryRun);
  }

  let settings;
  try {
    settings = parseSettings(current, record.path);
  } catch {
    return uninstallReport(record, "settings", "skip", "settings do not parse; left unchanged");
  }
  if (!removeEntry(settings, record.locator, record.entry)) {
    return uninstallReport(record, "settings", "skip", "recorded entry not found; left unchanged");
  }
  pruneEmptyLocator(settings, record.locator, record.createdFrom ?? 0);
  if (!record.existedBefore && Object.keys(settings).length === 0) {
    // Install created this file and the user edited nothing else, so removing
    // the entry empties it. Delete it instead of leaving `{}`.
    logDebug(`${dryRun ? "would delete" : "delete"} settings target ${record.path}`);
    if (!dryRun) {
      await removeFileQuiet(record.path);
    }
    return uninstallReport(record, "settings", "delete");
  }
  logDebug(`${dryRun ? "would write" : "write"} settings target ${record.path}`);
  if (!dryRun) {
    await writeTextAtomic(record.path, serializeSettings(settings, current));
  }
  return uninstallReport(
    record,
    "settings",
    "remove-entry",
    "the file changed after install; removed only the recorded entry, so the result is not byte-identical",
  );
}

async function restoreFile(record, dryRun) {
  const current = await readTextOrNull(record.path, { notDirIsMissing: true });
  if (current === null) {
    return uninstallReport(record, "file", "missing");
  }
  if (sha256(current) !== record.shaAfter) {
    return uninstallReport(
      record,
      "file",
      "skip",
      "owned file changed since install; left unchanged",
    );
  }
  return restoreOrDelete(record, "file", dryRun);
}

/**
 * Removes every target the manifest records for the selected harnesses under
 * the manifest lock. A dry run takes no lock and writes nothing. If lstat of the
 * home reports ENOENT, for any reason, the call takes no lock. It reads and writes
 * nothing, reports nothing to remove, and never creates the home. That includes
 * a Windows path that cannot name a directory: no install can exist there, so no
 * data is lost. Any other lstat error takes the locked path, so no branch mutates
 * without the lock.
 */
export async function uninstall(options = {}) {
  const home = options.home ?? resolveHome();
  // An install that creates the home after this `lstat` runs after the uninstall returned, as if the uninstall had come first.
  if (homeIsMissing(home)) {
    return [];
  }
  const resolved = { ...options, home };
  if (options.dryRun) {
    return runUninstall(resolved);
  }
  return withManifestLock(home, () => runUninstall(resolved));
}

function homeIsMissing(home) {
  try {
    lstatSync(home);
    return false;
  } catch (err) {
    return err?.code === "ENOENT";
  }
}

/** Runs the uninstall once the caller owns the manifest lock, or for a dry run. */
async function runUninstall({ harnesses, home, dryRun = false } = {}) {
  const manifest = await readManifest(home);
  const selected = (harnesses ?? HARNESS_ORDER).filter((harness) => manifest.harnesses[harness]);
  const reports = [];

  const selectedRecords = [];
  for (const harness of selected) {
    const record = manifest.harnesses[harness];
    for (const settings of record.settings ?? []) {
      reports.push(await restoreSettings({ ...settings, harness }, dryRun));
    }
    for (const file of record.files ?? []) {
      reports.push(await restoreFile({ ...file, harness }, dryRun));
    }
    selectedRecords.push({ harness, record });
  }

  if (!dryRun) {
    // Remove directories after every selected harness has deleted its files, in
    // one deepest-first pass, so a parent directory created by the first harness
    // can be removed once the directories and files of later harnesses under it
    // are gone.
    const ownerOf = new Map();
    for (const { harness, record } of selectedRecords) {
      for (const dir of record.dirs ?? []) {
        if (!ownerOf.has(dir)) ownerOf.set(dir, harness);
      }
    }
    const prunedByHarness = new Map(
      selectedRecords.map(({ harness }) => [harness, { removed: [], notDirs: [] }]),
    );
    const failedByHarness = new Map();
    const dirs = [...ownerOf.keys()].sort((a, b) => b.length - a.length);
    for (const dir of dirs) {
      const harness = ownerOf.get(dir);
      if (failedByHarness.has(harness)) continue;
      try {
        const pruned = await pruneEmptyDirs([dir]);
        const into = prunedByHarness.get(harness);
        into.removed.push(...pruned.removed);
        into.notDirs.push(...pruned.notDirs);
      } catch (err) {
        failedByHarness.set(harness, err);
      }
    }
    for (const { harness, record } of selectedRecords) {
      const failed = failedByHarness.get(harness);
      if (failed) {
        // The file and settings targets above were already restored or
        // deleted, so keep only the directory list. Their stale records would
        // make the next install read a missing recorded entry and skip the
        // whole harness, while the directory still needs a later retry.
        manifest.harnesses[harness] = { dirs: record.dirs ?? [] };
        reports.push({
          harness,
          kind: "dir",
          action: "failed",
          path: failed.path,
          detail:
            `the directory could not be removed (${failed.code}); ` +
            "kept for a later uninstall to retry",
        });
        continue;
      }
      const pruned = prunedByHarness.get(harness);
      for (const dir of pruned.notDirs) {
        reports.push({
          harness,
          kind: "dir",
          action: "skip",
          path: dir,
          detail: "not a directory; left in place",
        });
      }
      // A record kept only for its directories has no file or settings report,
      // so name each directory this retry removed, or the cleared record when
      // none remained, instead of printing nothing.
      if ((record.files ?? []).length === 0 && (record.settings ?? []).length === 0) {
        for (const dir of pruned.removed) {
          reports.push({ harness, kind: "dir", action: "delete", path: dir });
        }
        if (pruned.removed.length === 0 && pruned.notDirs.length === 0) {
          reports.push({
            harness,
            kind: "record",
            action: "clear",
            path: manifestPath(home),
            detail: "record kept only for directories; none left to remove",
          });
        }
      }
      delete manifest.harnesses[harness];
    }
  } else {
    for (const { harness } of selectedRecords) {
      delete manifest.harnesses[harness];
    }
  }

  if (!dryRun) {
    if (Object.keys(manifest.harnesses).length === 0) {
      await removeManifest(home);
    } else {
      await writeManifest(home, manifest);
    }
  }
  return reports;
}
