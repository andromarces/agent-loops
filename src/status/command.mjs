// `agent-loop status`: chooses between the terminal session and the JSON document.
import { logError, setLogsToStderr } from "../lib/log.mjs";
import { stateRoot } from "../lib/runstate.mjs";
import { rawTerminalSupported } from "../lib/terminal.mjs";
import { runStatusSession } from "./session.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { EMPTY_STORE, jsonDocument } from "./view.mjs";

const STATUS_USAGE = `
Usage:

  agent-loop status [--json]

Shows every batch and role run in the runs root and changes nothing. The state comes
from the runs root only. The repository name also reads the Git pointer files of the
stored work tree. In a terminal, select an entry with Up, Down, and Enter; Esc goes
back, r reads the store again, and q quits.

  --json    Print one JSON document with the batches and the role runs. This is also
            the output when stdin or stdout is not a terminal with raw mode.
`;
const FLAGS = new Set(["--json", "--help", "-h"]);

/**
 * Runs `agent-loop status` and returns the exit code: 2 for a usage error, 1 for a failure, else 0
 * or the code of the terminal session. Side effect: when the session ends during a read, calls
 * `exit` with that code, so the read does not hold the process.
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
    exit = (code) => process.exit(code),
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
  let reading = 0;
  const read = async () => {
    reading += 1;
    try {
      return await readSnapshot({ runsRoot, alive });
    } finally {
      reading -= 1;
    }
  };
  let code = 0;
  try {
    // Null when no terminal session runs: by choice, or because the input refuses raw mode.
    const session =
      !argv.includes("--json") && rawTerminalSupported({ input, output, env })
        ? await runStatusSession({
            input,
            output,
            signals,
            read,
            onEmpty: () => print(EMPTY_STORE),
          })
        : null;
    if (session === null) {
      print(JSON.stringify(jsonDocument(await read()), null, 2));
    } else {
      code = session;
    }
  } catch (err) {
    logError(err?.message ?? String(err));
    code = 1;
  }
  // The command only reads, so an abandoned read loses nothing.
  if (reading > 0) exit(code);
  return code;
}
