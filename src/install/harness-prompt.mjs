// Interactive checkbox prompt for the install and uninstall harness selection.
// It drives `node:readline` keypress events in raw mode.
// It adds no dependency because Node supplies the keypress events.
// The caller runs the numbered prompt when the terminal cannot host the list.
import { emitKeypressEvents } from "node:readline";
import { HARNESS_META, HARNESS_ORDER } from "../lib/harnesses.mjs";
import {
  canEnterRawMode,
  guardLateOutputError,
  rawTerminalSupported,
  writeSettled,
} from "../lib/terminal.mjs";

/** True when the streams and terminal support the raw-mode checkbox list. */
export { rawTerminalSupported as checkboxSupported };

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const HEADER = "Select harnesses: Up/Down move, Space toggles, Enter confirms.";

/**
 * Builds the checkbox rows in HARNESS_ORDER. `markDetected` labels the checked
 * harnesses as detected, which only the install prompt does.
 */
export function harnessCheckboxItems({
  harnesses = HARNESS_ORDER,
  checked = [],
  markDetected = false,
} = {}) {
  return harnesses.map((id) => ({
    id,
    label: HARNESS_META[id].label,
    checked: checked.includes(id),
    marker: markDetected && checked.includes(id) ? " [detected]" : "",
  }));
}

/** Rows that a block of lines occupies on a terminal of `columns` columns. */
function wrappedRows(lines, columns) {
  if (!(Number.isInteger(columns) && columns > 0)) {
    return lines.length;
  }
  return lines.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / columns)), 0);
}

/**
 * Renders the checkbox list and resolves one of three outcomes. `supported:
 * false` means the caller must run the numbered prompt. A cancelled prompt
 * (Ctrl+C or end of input) resolves no selection. Ctrl+D ends input, and so
 * does Ctrl+Z when `platform` is `win32`. Side effect: enables raw mode and
 * hides the cursor, and restores both before it settles.
 */
export async function askHarnessCheckboxes({
  items,
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  platform = process.platform,
} = {}) {
  const rawMode = canEnterRawMode(input);
  if (!rawTerminalSupported({ input, output, env }) || !rawMode) {
    return { supported: false, rawModeUnavailable: !rawMode };
  }
  try {
    input.setRawMode(true);
  } catch {
    return { supported: false, rawModeUnavailable: true };
  }

  const checked = items.map((item) => Boolean(item.checked));
  let cursor = 0;
  let drawnRows = 0;

  try {
    emitKeypressEvents(input);
  } catch (err) {
    try {
      input.setRawMode(false);
    } catch {
      // The original failure is the one to report.
    }
    throw err;
  }

  return await new Promise((resolve, reject) => {
    let settled = false;

    const detachInput = () => {
      input.off?.("keypress", onKeypress);
      input.off?.("end", onEnd);
      input.off?.("close", onEnd);
    };

    const render = () => {
      const lines = [
        HEADER,
        ...items.map(
          (item, index) =>
            `${index === cursor ? ">" : " "} [${checked[index] ? "x" : " "}] ` +
            `${item.label} (${item.id})${item.marker ?? ""}`,
        ),
      ];
      if (drawnRows > 0) {
        output.write(`\x1b[${drawnRows - 1}A\r`);
      }
      output.write(`\x1b[0J${lines.join("\n")}`);
      drawnRows = wrappedRows(lines, output.columns);
    };

    // Leaves raw mode and pauses the input first, so a failed cursor write
    // cannot skip them. Then waits for the cleanup writes, and the first
    // failure still reaches the caller.
    const settle = async (value, error) => {
      if (settled) {
        return;
      }
      settled = true;

      detachInput();
      let failure = error;
      try {
        input.setRawMode(false);
      } catch (err) {
        failure ??= err;
      }
      try {
        input.pause?.();
      } catch (err) {
        failure ??= err;
      }

      let streamError = null;
      const onCleanupError = (err) => {
        streamError ??= err;
      };
      output.on?.("error", onCleanupError);
      const chunks = [];
      if (drawnRows > 0) {
        chunks.push(`\x1b[${drawnRows - 1}A\r\x1b[0J`);
        drawnRows = 0;
      }
      chunks.push(SHOW_CURSOR);
      try {
        for (const chunk of chunks) {
          const writeError = await writeSettled(output, chunk);
          failure ??= writeError;
        }
      } finally {
        output.off?.("error", onCleanupError);
        output.off?.("error", onOutputError);
        guardLateOutputError(output);
      }
      failure ??= streamError;

      if (failure) {
        reject(failure);
      } else {
        resolve(value);
      }
    };

    const onOutputError = (error) => settle(null, error);

    const onKeypress = (sequence, key) => {
      if (settled) {
        return;
      }
      try {
        const name = key?.name ?? "";
        if ((key?.ctrl && name === "c") || sequence === "\x03") {
          return settle({ supported: true, canceled: true, reason: "sigint" });
        }
        if (
          (key?.ctrl && name === "d") ||
          sequence === "\x04" ||
          (platform === "win32" && sequence === "\x1a")
        ) {
          return settle({ supported: true, canceled: true, reason: "end" });
        }
        if (name === "return" || name === "enter" || sequence === "\r" || sequence === "\n") {
          return settle({
            supported: true,
            selected: items.filter((item, index) => checked[index]).map((item) => item.id),
          });
        }
        if (name === "space" || sequence === " ") {
          checked[cursor] = !checked[cursor];
          return render();
        }
        if (name === "up") {
          cursor = Math.max(0, cursor - 1);
          return render();
        }
        if (name === "down") {
          cursor = Math.min(items.length - 1, cursor + 1);
          return render();
        }
      } catch (err) {
        settle(null, err);
      }
    };

    const onEnd = () => settle({ supported: true, canceled: true, reason: "end" });

    input.on("keypress", onKeypress);
    input.on("end", onEnd);
    input.on("close", onEnd);
    output.on?.("error", onOutputError);

    try {
      output.write(HIDE_CURSOR);
      render();
    } catch (err) {
      settle(null, err);
    }
  });
}
