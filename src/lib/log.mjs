// Lifecycle logging at operational boundaries (AGENTS.md logging guideline).
// Every line is tagged with its level: "[agent-loop] <level>: <message>".
// info and debug go to stdout, warn and error to stderr; debug is shown only when
// the --verbose gate is on. Info, warn, and debug lines are length-bounded so untrusted content
// (for example a model echo in a validation error) cannot flood a line. logInfoFull and logWarnFull print a
// trusted, user-facing note in full, and logError prints an error in full, so a long path
// never hides the action the message asks for. Every line has secret-named environment
// values redacted first (ADR 0017), so a log line never echoes a secret that an error text held.
import { redactEnvSecrets } from "./redact.mjs";

const MAX_LENGTH = 300;

const warnCollectors = new Set();

let verbose = false;
let stderrOnly = false;

export function setVerbose(value) {
  verbose = Boolean(value);
}

/**
 * Routes info and debug lines to stderr as well. The role subcommand must keep
 * stdout reserved for its single JSON envelope, so it turns this on for its
 * whole lifetime.
 */
export function setLogsToStderr(value) {
  stderrOnly = Boolean(value);
}

function truncate(message) {
  message = redactEnvSecrets(message);
  // The cut and the ellipsis can form a value, so a cut line is redacted again. With `shrink` the
  // line stays within the bound.
  return message.length > MAX_LENGTH
    ? redactEnvSecrets(`${message.slice(0, MAX_LENGTH)}...`, undefined, { shrink: true })
    : message;
}

export function logDebug(message) {
  if (verbose) {
    (stderrOnly ? console.error : console.log)(`[agent-loop] debug: ${truncate(message)}`);
  }
}

function writeInfo(message) {
  (stderrOnly ? console.error : console.log)(`[agent-loop] info: ${message}`);
}

export function logInfo(message) {
  writeInfo(truncate(message));
}

/**
 * Prints an info line in full, without the 300-character bound. A post-install
 * note is trusted guidance the user must read to its last sentence, so the
 * bound that keeps untrusted content from flooding an ordinary line does not
 * apply.
 */
export function logInfoFull(message) {
  writeInfo(redactEnvSecrets(message));
}

export function logWarn(message) {
  const line = truncate(message);
  for (const lines of warnCollectors) lines.push(line);
  console.error(`[agent-loop] warn: ${line}`);
}

/** Runs `run` and returns each message that `logWarn` printed meanwhile, as cut and redacted. */
export async function warnLinesOf(run) {
  const lines = [];
  warnCollectors.add(lines);
  try {
    await run();
  } finally {
    warnCollectors.delete(lines);
  }
  return lines;
}

/**
 * Prints a warn line in full, without the 300-character bound. A trusted message
 * that names a path the user must act on keeps the whole path; redaction still applies.
 */
export function logWarnFull(message) {
  console.error(`[agent-loop] warn: ${redactEnvSecrets(message)}`);
}

/** Prints an error line in full, without the 300-character bound; redaction still applies. */
export function logError(message) {
  console.error(`[agent-loop] error: ${redactEnvSecrets(message)}`);
}
