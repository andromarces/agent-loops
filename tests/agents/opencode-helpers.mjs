// Fixtures shared by the opencode test files.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach } from "vite-plus/test";
import { restoreRunsRoot } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

export function textEvent(text, messageID) {
  return JSON.stringify({
    type: "text",
    sessionID: "sess-oc",
    part: messageID === undefined ? { text } : { text, messageID },
  });
}

export function errorEvent(error) {
  return JSON.stringify({ type: "error", sessionID: "sess-oc", error });
}

/**
 * Registers the cleanup of the runs root and the paths a dispatch test creates, and returns the
 * list that the test pushes them to.
 */
// Writes a fake opencode executable with the given script body lines and returns the bin folder.
export async function writeFakeOpenCode(dir, lines) {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const script = join(bin, "opencode");
  await writeFile(script, [`#!${process.execPath}`, ...lines, ""].join("\n"), "utf8");
  if (process.platform !== "win32") await chmod(script, 0o755);
  return bin;
}

export function trackDispatchPaths() {
  const dispatchPaths = [];
  afterEach(async () => {
    restoreRunsRoot();
    const paths = dispatchPaths.splice(0);
    // Every registered path is attempted so one failure cannot strand the rest, and the first
    // failure is rethrown so a real cleanup failure still fails the run.
    let firstError;
    for (const path of paths) {
      if (typeof path !== "string") {
        continue;
      }
      try {
        await removePath(path);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) {
      throw firstError;
    }
  });
  return dispatchPaths;
}
