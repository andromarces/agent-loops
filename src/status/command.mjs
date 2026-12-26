// `agent-loop status`: chooses between the terminal session and the JSON document.
import { logError, setLogsToStderr } from "../lib/log.mjs";
import { stateRoot } from "../lib/runstate.mjs";
import { canEnterRawMode, rawTerminalSupported } from "../lib/terminal.mjs";
import { runStatusSession } from "./session.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { EMPTY_STORE, jsonDocument } from "./view.mjs";

const STATUS_USAGE = `
Usage:

  agent-loop status [--json]

Shows every batch and role run in the runs root. It reads the local store only and
changes nothing. In a terminal, select an entry with Up, Down, and Enter; Esc goes
back, r reads the store again, and q quits.

  --json    Print one JSON document with the batches and the role runs. This is also
            the output when stdin or stdout is not a terminal with raw mode.
`;
const FLAGS = new Set(["--json", "--help", "-h"]);

/**
 * Runs `agent-loop status` and returns the exit code: 2 for a usage error, 1 for a failure, else 0
 * or the code of the terminal session.
 */
export async function runStatusCommand(
  argv,
  {
    runsRoot = stateRoot(),
    input = process.stdin,
    output = process.stdout,
    env = process.env,
    signals = process,
    print = console.log,
    alive,
  } = {},
) {
  // Stdout carries only the document.
  setLogsToStderr(true);
  const unknown = argv.find((arg) => !FLAGS.has(arg));
  if (unknown !== undefined) {
    logError(`Unknown argument: ${unknown}`);
    return 2;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    print(STATUS_USAGE);
    return 0;
  }
  try {
    const read = () => readSnapshot({ runsRoot, alive });
    const snapshot = await read();
    const interactive =
      !argv.includes("--json") &&
      rawTerminalSupported({ input, output, env }) &&
      canEnterRawMode(input);
    if (!interactive) {
      print(JSON.stringify(jsonDocument(snapshot), null, 2));
      return 0;
    }
    if (snapshot.batches.length === 0 && snapshot.roleRuns.length === 0) {
      print(EMPTY_STORE);
      return 0;
    }
    return await runStatusSession({ input, output, signals, snapshot, read });
  } catch (err) {
    logError(err?.message ?? String(err));
    return 1;
  }
}
