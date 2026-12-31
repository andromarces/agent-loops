import { fileURLToPath } from "node:url";
import { INHERITED_TMPDIR_ENV } from "../lib/inherited-tmpdir.mjs";

/**
 * Closing record every child turn must end with in a `json` run (ADR 0190, decisions 1, 2, and 10).
 * The record carries every result the parent needs, because the interactive envelope sends only the
 * report when it parses.
 */
export const jsonReportBlock = `
End your response with one report record in a fenced block, and nothing after it. The opening line holds only the fence and its tag, with no other text: \`\`\`agent-loop-report
It starts at column 0. The block holds one JSON object. Prose, quoted text, and ordinary fenced code may come before the record.

The object holds \`conclusion\`, \`why\`, \`blockers\`, \`checks\`, \`notes\`, and \`deferred\`. A value is a string or an array of strings, and an empty string is refused. \`conclusion\` and \`why\` are required and non-empty. \`blockers\` is required, and \`[]\` reads as \`none\`. \`checks\`, \`notes\`, and \`deferred\` may be omitted, \`null\`, or \`[]\`, which reads as \`null\`. An unknown key, a repeated key, or a value of another type is refused.

The record must hold every result the parent needs. Keep each finding, decision, check, and open item in the record.
`.trim();

/**
 * The keys of the JSON record in the order that `jsonReportBlock` states them.
 * A resumed delta turn restates that order from this list, so the keys have one source.
 */
export const jsonReportKeys = Object.freeze(
  [
    ...jsonReportBlock
      .split("\n")
      .find((line) => line.startsWith("The object holds"))
      .split(". ")[0]
      .matchAll(/`([a-z]+)`/g),
  ].map((match) => match[1]),
);

/**
 * Process rule for each full worker turn with a shell, each full reviewer turn, and each audit
 * reviewer turn (ADR 0037, ADR 0389). The dispatcher and the CLI of the run carry the work tree
 * path in their command lines. A kill by name or by match can end the run itself. A resumed delta
 * and a no-shell worker omit it.
 */
export const processRule =
  "Never stop, kill, or signal a process that your own commands did not start, and never select processes by name or by a command-line match. End only the exact PIDs your own commands started.";

/**
 * Secret file rule for every worker and reviewer turn. Init copies the untracked
 * `.env` of the main work tree into the run work tree, so a repository-wide search can read a
 * token from it. The rule is advisory, and the runtime does not detect a breach.
 */
export const secretFileRule =
  "Never read, print, or quote `.env`, `.dev.vars`, or another ignored secret file. Check a configuration value by name and presence only. Keep a content search to tracked files, for example `git grep`, or `rg` without `--no-ignore` and `-u`.";

/**
 * GitHub credential rule (ADR 0402). It renders on each full worker turn with a shell, full reviewer
 * turn, audit reviewer turn, and first headless orchestrator turn. A resumed delta and a no-shell
 * worker omit it. The rule is advisory, and the runtime does not see which credential a command uses.
 */
export const githubCredentialRule =
  "Let `gh` and `git` each keep its own default GitHub credential, unless the task names another. If GitHub denies permission, also as repository not found, report it and stop that write. Never repeat it through another tool, such as `gh api` or a connector. Do not change to another credential, token variable, account, SSH identity, keychain entry, secret file, or browser session that the task does not name. Never print a stored credential, for example with `gh auth token`, `git credential fill`, or a keychain command.";

const OUTPUT_FILE_SENTENCE =
  "Send long command output to a temporary or scratch file, and print only the lines that you need.";
const OUTPUT_PRINT_SENTENCE = "Print only the lines that you need from long command output.";
const OUTPUT_LINE_RANGE_SENTENCE = "Read line ranges, not whole files.";

/**
 * Tool-output rule for every full and resumed worker and reviewer turn (issue #2721). The worker
 * and reviewer forms send long output to a file and print only the needed lines. A read-only
 * reviewer sandbox cannot write a file, so its form carries only the print and line-range parts.
 * A `--worker-no-shell` worker gets only the line-range part.
 */
export function outputRule({ canWriteFile = true, lineRangeOnly = false } = {}) {
  if (lineRangeOnly) return OUTPUT_LINE_RANGE_SENTENCE;
  return `${canWriteFile ? OUTPUT_FILE_SENTENCE : OUTPUT_PRINT_SENTENCE} ${OUTPUT_LINE_RANGE_SENTENCE}`;
}

/**
 * Private-repository file rule for each full worker turn with a shell, each full reviewer turn,
 * and each audit reviewer turn (ADR 0275, ADR 0389). The headless orchestrator prompt and a
 * no-shell worker omit it (ADR 0390). A resumed delta turn does not repeat it.
 */
export const privateRepoFileRule =
  'For a file of a private repository, read it with local Git (`git show <ref>:<path>`) first. If the API is necessary, use `-H "Accept: application/vnd.github.raw+json"` or a `--jq` filter that leaves out `download_url`.';

/**
 * The turn time limit rule of the worker prompt (issue #2484). `timeout` is the run's
 * `--timeout` in seconds, and a null or zero value means no limit, which renders no rule.
 * `resumed` renders the short delta clause, which states the value only.
 */
export function workerTurnLimitRule(timeout, { resumed = false } = {}) {
  if (!Number.isFinite(timeout) || timeout <= 0) return null;
  const limit = `This turn has a time limit of ${timeout} seconds.`;
  return resumed
    ? limit
    : `${limit} Bound a probe of unknown size, and end with your report record and partial results before the limit.`;
}

/**
 * Bars contact with a host or service that the task does not name. A reviewer keeps
 * the GitHub reads of the review scope. A worker keeps the GitHub operations of its rules and a
 * host or service that the task names.
 */
export function unnamedHostRule({ namesHost = false } = {}) {
  const allowed = namesHost
    ? "GitHub operations that the rules allow stay allowed, and so does a host or service that the task names."
    : "GitHub reads that the rules allow stay allowed.";
  return `Contact no host or service that the task does not name. ${allowed} A local process or loopback server that a check starts stays allowed. Put a check that needs one in Checks as unverified and in Deferred.`;
}

/**
 * Local-browser rule for the full reviewer prompt, the audit reviewer prompt, and the full worker
 * prompt (issue #2676, ADR 0389). The worker prompt carries it only with a shell and without
 * `--worker-no-browser`. A resumed delta sends no copy. An operator browser connector and a shell
 * start stay the known limits of ADR 0244. The runtime does not see or control a browser that a
 * shell command starts.
 */
export const localBrowserRule =
  "For a check, start a local browser with no account: headless, or Edge with `--guest --disable-sync`. Capture the page, never the screen.";

/**
 * What a reviewer reads when the task asks about live data. The rule beside it bars
 * contact with a host or service that the task does not name.
 */
export const liveDataRule =
  "When the task asks about live data, read the repository's fixtures, schema, or documentation, and list the live question in `Deferred`.";

/**
 * Names the one way that a Codex shell command can reach the network despite the sandbox. The
 * orchestrator and reviewer prompts share it.
 */
export const SHELL_EXCEPTION =
  "A user Codex execpolicy rule that allows `bash -c`, `sh -c`, or `zsh -c` is an exception. That rule can run a shell command with an expansion outside the sandbox, with network. The runtime does not prevent that.";

/**
 * Scopes the Codex sandbox network limit to the shell commands that the sandbox runs. Every
 * orchestrator and reviewer prompt that states the limit uses this sentence.
 */
export const SHELL_ONLY_LIMIT_SENTENCE =
  "That limit covers shell commands only: it does not block model-side tools, such as web search, or any other channel outside the sandbox.";

/**
 * The actions that the remote-write rule bars. The orchestrator and reviewer prompts each add their
 * own lead sentence and status-read exception.
 */
export const REMOTE_WRITE_ACTIONS =
  "Do not create, edit, comment on, review, merge, push, or otherwise change an issue, a pull request, a branch, or any other remote state.";

const CLI_PATH = fileURLToPath(new URL("../cli.mjs", import.meta.url));

// Characters that one of bash, PowerShell, and cmd expands or reinterprets inside
// a double-quoted argument, so a path holding one is not rendered:
// - `"` ends the string in all three, and PowerShell also ends it on the
//   typographic quotes U+201C, U+201D, and U+201E;
// - `$` and a backtick expand in bash and PowerShell;
// - `%` expands in cmd, and `!` expands in cmd with delayed expansion and in
//   interactive bash history;
// - a control character (Unicode category Cc), a line break included, ends or
//   corrupts the line;
// - U+2028 and U+2029, which every prompt escapes as text (escape.mjs), so the
//   rendered command names another path. U+0085 is a control character.
//
// On Windows a backslash is a path separator and is rewritten to a slash first,
// so it is not listed. On POSIX it is a name character that bash reads as an
// escape inside double quotes. The path cannot be rewritten without pointing
// at another path, so a POSIX path holding one is refused.
//
// known-limit: a non-ASCII path is rendered as is, and cmd reads it through its
// active code page.
const UNSAFE_IN_QUOTES = /["$`%!\u201C\u201D\u201E\u{2028}\u{2029}\p{Cc}]/u;
const UNSAFE_IN_QUOTES_POSIX = new RegExp(`${UNSAFE_IN_QUOTES.source}|\\\\`, "u");

/**
 * The commands that run the CLI of this process in each shell form, or null when a path cannot be
 * quoted alike in every shell. `render` receives `paths`, each normalized like the Node
 * and CLI paths, and returns the arguments after the CLI script. The commands name the Node binary
 * and the CLI script that this process runs. They resolve for a global install, an `npm link`,
 * and a clone run through `node <repo>/src/cli.mjs` or `pnpm agent-loop`.
 *
 * A quoted executable path is a string expression in PowerShell and needs the call operator `&`.
 * Bash and cmd reject that operator, so Windows gets two forms.
 * @returns {Array<{ shell: string, command: string }> | null}
 */
export function cliCommandForms(
  render,
  { execPath = process.execPath, cliPath = CLI_PATH, platform = process.platform, paths = [] } = {},
) {
  const windows = platform === "win32";
  // Only a Windows path separator becomes a slash. A POSIX backslash is a name
  // character, and rewriting it points the command at another path. Backslashes
  // become slashes, which Node accepts on Windows.
  const all = [execPath, cliPath, ...paths].map((path) =>
    windows ? path.replaceAll("\\", "/") : path,
  );
  const unsafe = windows ? UNSAFE_IN_QUOTES : UNSAFE_IN_QUOTES_POSIX;
  if (all.some((path) => unsafe.test(path))) return null;
  const [node, cli, ...rest] = all;
  const plain = `"${node}" "${cli}" ${render(...rest)}`;
  if (!windows) return [{ shell: "sh", command: plain }];
  // Probed on Windows: bash and cmd run the plain form, PowerShell 5.1 and 7 run the `&` form, and each rejects the other's form.
  // None of these commands promise `agent-loop` on PATH.
  return [
    { shell: "PowerShell", command: `& ${plain}` },
    { shell: "bash or cmd", command: plain },
  ];
}

const ONE_TEST_AT_A_TIME =
  "Run one test command at a time. Start no concurrent copy of a test run and no test run in the background, also when it ends inside the same command.";

// Only the form that renders a wrapper can name the `--if-held` form of a single-test run.
const SINGLE_TEST_TARGETED =
  "A single-test run is a targeted run and takes the --if-held wrapper form.";

const NO_LOAD_GENERATORS =
  "Start no CPU or memory load generator, no busy loop, and no detached or background process that can outlive the turn. Use the required CI checks as the evidence under load.";

const TARGETED_RUN_BOUND_ITEMS = `
  - A targeted run covers the test files that mirror the changed source files first.
  - Then come the test files that import a changed source file directly.
  - Then come the test files of the direct importers of a changed source file.
  - Last come the test files that name the path or file name of a changed file that is not an importable module.
  - A script, a config file, and a template are examples.
  - A targeted run covers at most 10 test files in total, and never a whole directory.
`;

// The wrapper command of a full suite. `testSlotRule`, `fullSuiteRule`, and `redRunRule` branch on
// whether it can be quoted. The direct fallback of ADR 0044 covers the red run too (ADR 0096).
const slotCommandForms = (options) =>
  cliCommandForms(() => "test-slot -- <suite command as separate arguments>", options);

// The rule also bars a load generator and a process that outlives the turn.

// A targeted run covers at most 10 files. The order is the mirror files, then the files that import
// a changed source file directly. Then come the files of direct importers, then the files that name
// a changed non-module file. The argument-vector form is the default from Git Bash on Windows, with
// the Windows executable limit. The one-string form stays, and the rule names the platform shell
// that runs it.
/**
 * The test-run rule for full shell worker turns, full reviewer turns, and audit reviewer turns.
 * A resumed delta omits it (ADR 0040, ADR 0389). A targeted test file runs through the
 * `test-slot` wrapper with `--if-held`, directly when all slots are free. A held slot waits within
 * the wrapper, and an unquotable path leaves a direct targeted run. Any broader run is a full suite
 * and uses the plain wrapper, or the required CI checks stand in. It also runs one test command at
 * a time, with no concurrent copy and no background test run.
 */
export function testSlotRule(options = {}) {
  const forms = slotCommandForms(options);
  const platform = options.platform ?? process.platform;
  if (forms === null) {
    return `Run a targeted test file directly.${TARGETED_RUN_BOUND_ITEMS}
  - ${ONE_TEST_AT_A_TIME}
  - Do not run a broader run or a full test suite in this run. Rely on the required CI checks. This run cannot render a test slot command for its paths.
  - ${NO_LOAD_GENERATORS}`;
  }
  const commands = forms.map(({ shell, command }) => `${shell}: ${command}`).join(" ; ");
  const windowsBullets =
    platform === "win32"
      ? "  - From Git Bash on Windows, use this argument-vector form as the default.\n  - On Windows, the vector must start with a real executable such as node, not a .cmd or .bat shim.\n"
      : "";
  const wrapperShell =
    platform === "win32"
      ? "The wrapper runs the quoted command in cmd.exe on Windows and /bin/sh on POSIX, not in your shell tool. From Git Bash on Windows, pass `bash -c '<command>'` or use absolute paths."
      : "The wrapper runs the quoted command in /bin/sh, not in your shell tool.";
  return `Run a targeted test file through the test slot wrapper with --if-held. The wrapper runs directly while all slots are free and waits for a slot while any slot is held.
${TARGETED_RUN_BOUND_ITEMS}
  - Run any broader run through the test slot wrapper, as a full suite.
  - Run a full test suite only through the test slot wrapper, which waits for a free machine-wide test slot. Or rely on the required CI checks.
  - Use the command for the shell that your shell tool runs. Pass the suite command as an argument vector after --.
  - ${commands}
  - Two or more arguments after -- form an argument vector that runs without a shell, so no shell quoting applies.
${windowsBullets}  - One argument after -- keeps the shell-string form.
  - ${wrapperShell}
  - For a targeted run, put --if-held after test-slot and pass the targeted command as the same vector.
  - Exit code 75 means that no slot was free within the wait bound and the command did not run. Report it as unresolved, not as a pass or a failure.
  - ${ONE_TEST_AT_A_TIME}
  - ${SINGLE_TEST_TARGETED}
  - ${NO_LOAD_GENERATORS}`;
}

// The three body-lock command forms. A shell worker prompt renders them through
// `bodyLockCommandForms` when its body-edit gate is open. Each names the Node binary and CLI script of the run.
// A list is null when a path cannot be quoted, and `bodyLockRule` then gives the fallback.
export const BODY_LOCK_READ_COMMAND = () =>
  "body-lock --repo <owner>/<repo> --number <n> --read <file> [--kind issue|pr]";
export const BODY_LOCK_REPLACE_COMMAND = () =>
  "body-lock --repo <owner>/<repo> --number <n> --replace <first file> <edited file> [--kind issue|pr]";
export const BODY_LOCK_APPEND_COMMAND = () =>
  "body-lock --repo <owner>/<repo> --number <n> --append-file <path> [--kind issue|pr]";

/**
 * The body-lock command forms of one run: the read, replace, and append forms, each a list per
 * shell form. A list is null when a path cannot be quoted the same way in every shell
 * (`cliCommandForms`), and `bodyLockRule` then gives the fallback. A shell worker prompt renders
 * its body-lock commands from here when its body-edit gate is open. The headless parent prompt points to the worker prompt without carrying a command.
 */
export function bodyLockCommandForms(options) {
  return {
    read: cliCommandForms(BODY_LOCK_READ_COMMAND, options),
    replace: cliCommandForms(BODY_LOCK_REPLACE_COMMAND, options),
    append: cliCommandForms(BODY_LOCK_APPEND_COMMAND, options),
  };
}

export const BODY_DIFF_COMMAND = () => "body-diff <first file> <edited file>";

/**
 * The body-diff command forms of one run are lists per shell form and null when a path cannot be quoted in
 * every shell (`cliCommandForms`). A shell worker prompt whose paths render these forms names the
 * Node binary and CLI script, with the body-lock path options. A no-shell worker omits the body-diff rule.
 * The locked path prints the diff during replace. The shell fallback carries the body-diff rule, which gives text instructions when the command cannot render.
 * @returns {Array<{ shell: string, command: string }> | null}
 */
export function bodyDiffCommandForms(options) {
  return cliCommandForms(BODY_DIFF_COMMAND, options);
}

/**
 * Returns the shared-body edit rule for a PR or issue-task worker turn.
 * The rendered path names the read, replace, and append CLI forms and their locks.
 * A path that cannot be quoted leaves the read-write-read rule with the restore.
 * That fallback states that no lock is taken.
 * It implements ADR 0208, ADR 0238, ADR 0260, ADR 0271, ADR 0321, and ADR 0388.
 */
export function bodyLockRule(options) {
  const forms = bodyLockCommandForms(options);
  if (forms.read === null || forms.replace === null || forms.append === null) {
    return `Run the body edit as a read-write-read. Read the body to a file right before the write. Compare the edited file with the first read. Write it. Re-read it. Then restore any item that the first read held and the re-read lacks. Check the re-read the same way as the first read: a nonzero exit status or a 0-byte re-read file is a failed re-read. On a failed re-read, restore nothing, write nothing more, and report the failure. A restore runs only after a re-read that passed the check. It re-adds only the items that the first read held and that valid re-read lacks. This run cannot render the body-lock command for its paths. So no lock is taken. An append-only edit takes the same read-write-read path. A concurrent writer can still drop a line.`;
  }
  const commandLines = (label, list) =>
    list.map(({ shell, command }) => `  - ${label} form: ${shell}: ${command}`);
  return [
    "Run the whole edit of a shared issue or pull request body with body-lock for that repository and number.",
    "Each body-lock call takes the machine-wide lock for itself, and another body-lock call on this machine waits for it.",
    "Each command names the Node binary and CLI script of the run.",
    "  - The read form writes the live body to <file>. Keep the first read file unchanged, and edit a copy outside the repository.",
    ...commandLines("Read", forms.read),
    "  - Change only the target lines in the edited file.",
    "  - The replace form checks the live body against the first read, prints changed lines, writes, and reads back. `--replace` refuses when the live body differs from the first file. It exits 1 without writing. It exits 0 without writing when the live body and the edited file both equal the first file. A read-back equal to the edited body exits 0.",
    ...commandLines("Replace", forms.replace),
    "  - Check the printed lines after the command. When a line outside the target changed, read the body again and correct it with a new replace call.",
    "  - A nonzero exit leaves the edit unconfirmed.",
    "  - For an append-only edit, use the append form. It appends only lines that the body lacks, writes with --body-file, and re-reads.",
    "  - It verifies the first-read and appended lines and restores only a missing line from a valid re-read. When they are present it writes nothing.",
    ...commandLines("Append", forms.append),
    "  - Write UTF-8 lines, one per row, with one empty row where a blank line goes. Write them to <path> outside the repository with your file-edit tool or a quoted heredoc.",
    "  - A shell can expand an argument. --kind issue|pr names the body kind.",
    "  - The lock covers only writers on this machine that take it. A human edit or an edit from another machine takes no lock and still races.",
  ].join("\n");
}

// The targeted-run restatement sits beside the task text, where a task names its own test command
// (ADR 0223).
/**
 * The targeted-run restatement of a full shell worker prompt (ADR 0223, ADR 0389). It names the
 * `--if-held` wrapper form for a targeted test file, a single test, and a test command that the task names.
 * A path that cannot be quoted renders no wrapper, so the line keeps the direct targeted run and its 10-file bound.
 * A resumed delta and a no-shell worker omit it.
 */
export function targetedRunRule(options) {
  if (slotCommandForms(options) === null) {
    return "Run a targeted test file directly, also when the task, a repository doc, or a script names the test command. A targeted run covers at most 10 test files, never a whole directory.";
  }
  return "Run a targeted test file, and a single test, through the test slot wrapper as `test-slot --if-held -- <command>`, also when the task, a repository doc, or a script names the test command.";
}

// The line sits beside the task text, where a task, a repository doc, or a script names its own test
// command (ADR 0166).
/**
 * The full-suite restatement of a full shell worker prompt (ADR 0166, ADR 0389). It names the test slot wrapper as the
 * only form of a full suite when this run can render it. A path that cannot be quoted renders no
 * wrapper, so the line bars a full suite in this turn and names the required CI checks.
 * A resumed delta and a no-shell worker omit it.
 */
export function fullSuiteRule(options) {
  if (slotCommandForms(options) === null) {
    return "No full suite runs in this turn, even when the task, a repository doc, or a script names the suite command. Rely on the required CI checks.";
  }
  return "A full suite, for example `npm test`, `pnpm test`, or `vp test run`, runs only through the test slot wrapper, or not at all. This holds also when the task, a repository doc, or a script names the suite command.";
}

// A held test slot must not make a worker skip or reorder the red run: the wait stays inside the
// turn, and a run that did not start reaches `Checks` (ADR 0096).

/**
 * The TDD red-run rule of a full shell worker turn covers one or a few test files (ADR 0096, ADR 0389).
 * That targeted run under ADR 0044 waits within the shell tool bound when a slot is held.
 * A red run that did not start is reported as not run, with its reason.
 * Never implement the fix first or restore the old source to stand in for it.
 * An unquotable wrapper command leaves a direct run with the 10-file bound.
 * A resumed delta and a no-shell worker omit it.
 */
export function redRunRule(options) {
  const noWrapper = slotCommandForms(options) === null;
  const run = noWrapper
    ? "run it directly, holding no slot, and do not implement the fix before it. A red run covers at most 10 test files, never a whole directory."
    : "run it through the wrapper with `--if-held`, and do not implement the fix before it. While any slot is held, the wrapper waits for a slot. Pass the `--wait` flag below the shell tool bound of the harness, so the wait ends inside the turn.";
  const report = noWrapper
    ? "Report a red run that did not happen in `Checks` as not run, with the reason, and name it in `Blockers`."
    : "If the wrapper does not start the red run, report it in `Checks` as not run, with the reason, and name it in `Blockers`.";
  return `A red run of one or a few test files that must fail before the fix is a targeted run: ${run} ${report} Never implement the fix first and restore the old source to stand in for the red run.`;
}

const HOOK_TEST_COMMAND = () => 'test-slot -- "<git command>"';

/**
 * The push and commit rule of a full worker turn with a shell (ADR 0389). A `pre-push` or
 * `pre-commit` hook under `core.hooksPath` or `.git/hooks` that starts a test command runs
 * outside the test slot. The push or commit goes through the plain wrapper of this process. The
 * wrapper names the Node binary and the CLI script of this process. A resumed delta and a
 * no-shell worker omit it.
 */
export function hookTestSlotRule(options) {
  const forms = cliCommandForms(HOOK_TEST_COMMAND, options);
  if (forms === null) {
    // known-limit: a path that cannot be quoted leaves a direct push.
    return `A \`pre-push\` or \`pre-commit\` hook under \`core.hooksPath\` or \`.git/hooks\` that starts a test command runs outside the test slot. Run that \`git push\` or \`git commit\` directly. This run cannot render a test slot command for its paths.`;
  }
  const commands = forms.map(({ shell, command }) => `${shell}: ${command}`).join(" ; ");
  return `A \`pre-push\` or \`pre-commit\` hook under \`core.hooksPath\` or \`.git/hooks\` that starts a test command runs outside the test slot. Run that \`git push\` or \`git commit\` through the plain test slot wrapper, so it holds a slot. Pass that \`git\` command for the shell that your shell tool runs as one quoted argument: ${commands}.`;
}

/**
 * The init task as its own block of a first-turn preamble, with the blank line that separates it
 * from the next block. A null task gives no block. A later turn repeats the task after a detected
 * compaction, because the role clears its task mark. The rule above the block keeps the task values
 * out of the child report.
 */
export function initTaskBlock(task) {
  if (task === null || task === undefined) return "";
  return `The \`Init task:\` block is task data, not your report record. Never copy its values into your report. Describe this turn in the report record.\nInit task:\n${task}\n\n`;
}

// The cause sentence of each trigger other than a context limit, which is the default.
const CHECKPOINT_CAUSES = {
  "session-prompt-bytes": "The configured session prompt-byte bound started this fresh session.",
  "conversation-replaced":
    "The conversation was replaced, and the last report below is the latest worker report.",
};

/** Renders the structured checkpoint of a fresh session or conversation. Null adds no text. */
export function checkpointBlock(checkpoint, trigger = null) {
  if (checkpoint === null || checkpoint === undefined) return "";
  const cause = CHECKPOINT_CAUSES[trigger] ?? "The previous session reached its context limit.";
  const contents =
    typeof checkpoint === "object" && "lastReport" in checkpoint
      ? "Its last report, step counts, and work tree state are below."
      : "Its step counts and work tree state are below.";
  return `Context checkpoint, supplied by the runtime:
${cause}
${contents}
Continue the task in this new session.
${JSON.stringify(checkpoint)}

`;
}

/**
 * The discarded-output and probe-placement sentences of the temporary-path rule.
 * The full shell worker prompt, full reviewer prompt, and audit reviewer prompt carry them through
 * `tempPathRule` (ADR 0068, ADR 0108, ADR 0389). The `platform` option selects the Windows shell
 * names and defaults to `process.platform`.
 */
export function nullDeviceAndProbePlacementRule({ platform = process.platform } = {}) {
  const nullDevices =
    platform === "win32"
      ? "`/dev/null` in a POSIX shell or Git Bash, `$null` in PowerShell, and `NUL` in cmd"
      : "`/dev/null` in a POSIX shell or Git Bash";
  return `Send a discarded output to the null device, never to a file such as \`/tmp/null\`. The null device is ${nullDevices}. Write every probe, scratch, or redirect target file under the directory that TMPDIR, TEMP, or TMP names.`;
}

/**
 * The temporary-path rule of the worker and reviewer prompts. `place` names the tree that the
 * temporary path lies outside of, and `literalExample` optionally extends the bar on a literal path.
 * The `platform` option selects the Windows shell forms and defaults to `process.platform`.
 */
export const tempPathRule = (place, literalExample = "", { platform = process.platform } = {}) => {
  const placement = `Build a temporary path outside the ${place} from the directory that TMPDIR, TEMP, or TMP names, when one is set. Never write a literal path to the system temporary directory${literalExample}. The runtime can remove the directory that those variables name after this turn, but not a path outside it. When none is set, use the temporary directory that the platform reports.`;
  const nullDevice = nullDeviceAndProbePlacementRule({ platform });
  return platform === "win32" ? `${placement} ${nullDevice}` : `${placement}\n  - ${nullDevice}`;
};

/**
 * The temporary-file removal rule of the worker and reviewer prompts.
 * `place` names the tree that the temporary path lies outside of, and `example` optionally adds one example sentence.
 * When `turnDirectory` is true, the directory that `TMPDIR`, `TEMP`, or `TMP` names is off-limits.
 * The rule then limits removal to the worker's own scratch subdirectory, and names the fallback when its creation fails (issue #2055).
 * Otherwise, the rule exempts the private turn directory, which the runtime removes.
 * The `al-` prefix and a parent equal to the first path in `AGENT_LOOP_INHERITED_TMPDIR` identify it at the start of the turn.
 */
export const tempRemovalRule = (place, example = "", { turnDirectory = false } = {}) => {
  if (!turnDirectory) {
    return `Before the report record, remove every temporary file or directory that this turn created outside the ${place}. Name in Notes any entry that you cannot remove. The private turn directory is the one exception: the directory that \`TMPDIR\`, \`TEMP\`, or \`TMP\` names when this turn starts. It exists only when its name starts with \`al-\` and its parent is the first path in \`${INHERITED_TMPDIR_ENV}\`. The runtime that created it removes it. Do not remove it, and do not report an entry in it as a leftover.${example}`;
  }
  return `Before the report record, remove the temporary entries that this turn created outside the ${place}. Never remove the directory that \`TMPDIR\`, \`TEMP\`, or \`TMP\` names, or an entry in it that the coding tool or the runtime created. Put your own scratch files in a subdirectory of it that you create, and remove only that subdirectory. If you cannot create the subdirectory, put the scratch files directly in that directory and remove only those files. The runtime removes the private turn directory that it created. Name in Notes any entry that you cannot remove.${example}`;
};

// Shared clauses of the probe-copy rule. Each clause appears once, and both variants interpolate it.
const PROBE_UNRESOLVED = "report the probe as unresolved in Checks.";
const NO_DEPENDENCY_INSTALL = "dependency install, repair, or update";
const SHARED_PACKAGE_STORE = "the shared package store";

const PROBE_IS_GIT_WORK_TREE =
  "When a probe of another commit needs a copy, the copy is a Git work tree made with `git worktree add` under the turn temporary directory. It is not an archive extraction. It never links or junctions a directory of any work tree or checkout (run work tree, the primary checkout, or another work tree) into it.";

// The install ban covers a copy of the same commit as well as a copy of another commit.
const PROBE_INSTALL_BAN = `Run no ${NO_DEPENDENCY_INSTALL} in any probe copy.`;

const PROBE_REMOVE_WORK_TREE =
  'Remove the probe work tree with `git worktree remove --force "<probe copy>"` before any folder delete.';

// The reviewer keeps the plain copy method: `git worktree add` writes to the shared
// worktree registry, which the read-only turn does not change. The ban covers a copy of the current
// commit as well as a copy of another commit.
const PROBE_REVIEWER_NO_LINK =
  "A probe copy of the repository can be of the current commit or another commit. It never links or junctions a directory of any work tree or checkout (work tree, the primary checkout, or another work tree) into it.";

const PROBE_LINK_SAFE_REMOVAL_WINDOWS =
  '`cmd.exe /c rmdir /s /q "<probe copy with backslashes>"` in cmd.exe or PowerShell, `MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<probe copy>")"` in Git Bash, or ';

const PROBE_LINK_SAFE_REMOVAL = (platform) =>
  platform === "win32"
    ? `When a probe copy holds a link or junction, remove it without a recursive delete that follows links. Use ${PROBE_LINK_SAFE_REMOVAL_WINDOWS}\`rm -rf "<probe copy>"\` on POSIX.`
    : `When a probe copy holds a link or junction, remove it without a recursive delete that follows links: \`rm -rf "<probe copy>"\` on POSIX.`;

const probeCopyText = {
  "work tree": (platform) =>
    `${PROBE_IS_GIT_WORK_TREE} A probe copy with no dependencies of its own runs only commands that need none. ${PROBE_INSTALL_BAN} ${PROBE_REMOVE_WORK_TREE} ${PROBE_LINK_SAFE_REMOVAL(platform)}
  - A tool like \`vp\` installs into ${SHARED_PACKAGE_STORE} when it finds no usable \`node_modules\`. Every work tree that links the store sees that write.`,
  repository: (platform) =>
    `Run no ${NO_DEPENDENCY_INSTALL} in this turn. Start no command that installs. Examples are a package manager install, add, update, or repair command, and a test runner that installs when it finds no usable installed dependencies. An install writes to ${SHARED_PACKAGE_STORE} outside the repository. It reaches every work tree that links it. The runtime mutation check does not see those writes. ${PROBE_REVIEWER_NO_LINK} ${PROBE_LINK_SAFE_REMOVAL(platform)} The runtime sets the environment. In that environment, the dependency check of a package manager warns and never installs before a run or exec command. In a probe copy, call the installed binary instead of a package manager run or exec command, or ${PROBE_UNRESOLVED}`,
};

/**
 * The probe-copy dependency rule of the worker and reviewer prompts. `place` selects the wording
 * that the prompt for that tree carries. The `platform` option selects the removal form and
 * defaults to `process.platform`.
 */
export const probeCopyRule = (place, { platform = process.platform } = {}) =>
  probeCopyText[place](platform);

/** What a pull request body describes. The worker, reviewer, and orchestrator prompts share it. */
export const PR_BODY_SCOPE =
  "The body describes only the committed or published repository state and names no untracked file, local-only change, local probe, or machine-specific path. A local probe is a throwaway script, repository, or input that is not committed. The body may list the result of a documented project command, such as the test, format, or lint command, that ran on the pushed head.";

/** The whole-change duty of a pull request body and title. The worker and orchestrator prompts share it. */
export const PR_BODY_WHOLE_CHANGE =
  "Both describe the whole change of the pushed head against the base branch, for a reader who saw no earlier head. A fix turn adds to or corrects that description, and never replaces it with the fix. Use no words that refer to an earlier head, such as `now` or `back to`.";

/** The finish gate sentence that the reviewer and orchestrator prompts share. */
export const REQUIRE_CI_GATE_SENTENCE =
  "The --require-ci finish gate re-reads GitHub and enforces the condition.";

/** The sentence that a PR-head compare finish states after its condition. */
export const NO_CHECK_CLAIM =
  "It reads no required-check source and claims no check result, so the finish summary still states in verified what the checks showed.";
