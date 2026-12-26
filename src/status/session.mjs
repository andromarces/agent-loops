// The terminal session of `agent-loop status`: raw-mode keys, one screen at a time, and one cleanup
// for every way out. It reads the store once at the start and then only on `r`, and has no timer.
import { emitKeypressEvents } from "node:readline";
import { guardLateOutputError, writeSettled } from "../lib/terminal.mjs";
import { batchScreen, frame, listScreen, loopScreen, roleScreen } from "./view.mjs";

// Automatic wrap is off for the session, so a character that the width table misjudges is clipped
// and adds no row. It is on only around a line that must wrap.
const WRAP_ON = "\x1b[?7h";
const WRAP_OFF = "\x1b[?7l";
const ENTER_SCREEN = `\x1b[?1049h\x1b[?25l${WRAP_OFF}`;
const LEAVE_SCREEN = `${WRAP_ON}\x1b[?25h\x1b[?1049l`;
const CLEAR = "\x1b[H\x1b[2J";
const READING = "Reading...";

const level = (screen, more) => ({ screen, selected: undefined, index: 0, offset: 0, ...more });

/**
 * Runs the screens until the user leaves. `read` returns a snapshot at the start and for each `r`.
 * A first snapshot with no entry ends the session with 0 and then calls `onEmpty`. Resolves the
 * exit code: 0 for `q` and end of input, 130 for Ctrl+C and SIGINT, 143 for SIGTERM. Resolves null,
 * with nothing written and no handler added, when the input refuses raw mode. Rejects on a failed
 * read, draw, or stream. Side effect: enables raw mode and the alternate screen, turns automatic
 * wrap off, and restores all three before it settles.
 */
export function runStatusSession({ input, output, signals = process, read, onEmpty }) {
  try {
    input.setRawMode(true);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    let held = null;
    let busy = false;
    let settled = false;
    const stack = [level("list")];
    const columns = () => output.columns || 80;

    // The screen of one stack level, or null when its entry is gone.
    const screenOf = ({ screen, batchId, loopKey, roleId }) => {
      if (screen === "list") return listScreen(held, columns());
      if (screen === "role") {
        const run = held.roleRuns.find((entry) => entry.id === roleId);
        return run === undefined ? null : roleScreen(run, columns());
      }
      const batch = held.batches.find((entry) => entry.id === batchId);
      if (batch === undefined) return null;
      if (screen === "batch") return batchScreen(batch, columns());
      const loop = batch.loops.find((entry) => entry.key === loopKey);
      return loop === undefined ? null : loopScreen(batch, loop, columns());
    };

    const idsOf = (screen) =>
      screen.body.filter((item) => item.id !== undefined).map((item) => item.id);

    const draw = () => {
      if (held === null) return void output.write(`${CLEAR}${READING}`);
      while (stack.length > 1 && screenOf(stack.at(-1)) === null) stack.pop();
      const top = stack.at(-1);
      const screen = screenOf(top);
      const ids = idsOf(screen);
      // The selection follows the entry, and keeps its place when the entry is gone.
      const found = ids.indexOf(top.selected);
      top.index = found >= 0 ? found : Math.max(0, Math.min(top.index, ids.length - 1));
      top.selected = ids[top.index];
      const drawn = frame(screen, {
        cursor: top.index,
        offset: top.offset,
        columns: columns(),
        rows: output.rows || 24,
      });
      top.offset = drawn.offset;
      const text = drawn.lines.map((line, index) =>
        drawn.wraps.has(index) ? `${WRAP_ON}${line}${WRAP_OFF}` : line,
      );
      output.write(`${CLEAR}${text.join("\n")}`);
    };

    const settle = async (code, error, after) => {
      if (settled) return;
      settled = true;
      input.off("keypress", onKeypress);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onError);
      output.off("resize", onResize);
      signals.off("SIGINT", onSigint);
      signals.off("SIGTERM", onSigterm);
      // The screen is left before raw mode ends. In the other order, the Windows console host crashes
      // and takes the shell with it (ADR 0360).
      const writeError = await writeSettled(output, LEAVE_SCREEN);
      let failure = error;
      for (const restore of [() => input.setRawMode(false), () => input.pause()]) {
        try {
          restore();
        } catch (err) {
          failure ??= err;
        }
      }
      output.off("error", onError);
      guardLateOutputError(output);
      failure ??= writeError;
      if (failure) return reject(failure);
      after?.();
      resolve(code);
    };

    const onError = (error) => settle(1, error);
    const onEnd = () => settle(0);
    const onSigint = () => settle(130);
    const onSigterm = () => settle(143);
    const onResize = () => {
      try {
        draw();
      } catch (err) {
        onError(err);
      }
    };

    const refresh = async () => {
      busy = true;
      const next = await read();
      busy = false;
      if (settled) return;
      if (held === null && next.batches.length === 0 && next.roleRuns.length === 0) {
        return settle(0, undefined, onEmpty);
      }
      held = next;
      draw();
    };

    const move = (top, step) => {
      const ids = idsOf(screenOf(top));
      if (ids.length === 0) {
        top.offset = Math.max(0, top.offset + step);
        return;
      }
      top.index = Math.max(0, Math.min(top.index + step, ids.length - 1));
      top.selected = ids[top.index];
    };

    const open = (top) => {
      if (top.selected === undefined) return;
      if (top.screen === "batch") {
        stack.push(level("loop", { batchId: top.batchId, loopKey: top.selected }));
      } else if (top.screen === "list") {
        const [kind] = top.selected.split(":", 1);
        const id = top.selected.slice(kind.length + 1);
        stack.push(level(kind, kind === "batch" ? { batchId: id } : { roleId: id }));
      }
    };

    const onKeypress = (sequence, key) => {
      if (settled) return;
      const name = key?.name ?? "";
      try {
        if ((key?.ctrl && name === "c") || sequence === "\x03") return void settle(130);
        if (name === "q") return void settle(0);
        if (busy) return;
        const top = stack.at(-1);
        if (name === "r") return void refresh().catch(onError);
        if (name === "up") move(top, -1);
        else if (name === "down") move(top, 1);
        else if (name === "return" || name === "enter") open(top);
        else if (name === "escape") {
          if (stack.length > 1) stack.pop();
        } else return;
        draw();
      } catch (err) {
        onError(err);
      }
    };

    try {
      emitKeypressEvents(input);
      input.on("keypress", onKeypress);
      input.on("end", onEnd);
      input.on("close", onEnd);
      input.on("error", onError);
      output.on("error", onError);
      output.on("resize", onResize);
      signals.on("SIGINT", onSigint);
      signals.on("SIGTERM", onSigterm);
      input.resume();
      output.write(ENTER_SCREEN);
      draw();
      refresh().catch(onError);
    } catch (err) {
      onError(err);
    }
  });
}
