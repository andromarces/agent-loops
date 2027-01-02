import { escapeLineSeparators } from "./escape.mjs";
import {
  bodyDiffCommandForms,
  bodyLockCommandForms,
  bodyLockRule,
  checkpointBlock,
  fullSuiteRule,
  hookTestSlotRule,
  initTaskBlock,
  jsonReportBlock,
  jsonReportKeys,
  localBrowserRule,
  outputRule,
  PR_BODY_SCOPE,
  PR_BODY_WHOLE_CHANGE,
  privateRepoFileRule,
  probeCopyRule,
  processRule,
  redRunRule,
  secretFileRule,
  githubCredentialRule,
  targetedRunRule,
  tempPathRule,
  tempRemovalRule,
  testSlotRule,
  unnamedHostRule,
  workerTurnLimitRule,
} from "./rules.mjs";

// A closing keyword in a commit message closes the issue at merge, even after the PR body changes
// to `Refs`.
const commitLinkRule =
  "Link an issue only in the pull request body or the Development panel. Never put a closing keyword, such as `Closes`, `Fixes`, or `Resolves`, in a commit message.";

// A shell can leave a typed escape unexpanded, and a message cannot be amended without a
// force-push after the push.
const commitMessageRule =
  "Write a commit message of more than one line with `git commit -F <file>`, or with one `-m` for each paragraph. Never type `\\n` for a line break. After each commit and before the push, read the message back with `git log -1 --format=%B`, and amend it if it holds `\\n` text in place of a line break.";

const prBodyRule = `After each push, if the branch has an open pull request, update the pull request body and the pull request title in place. ${PR_BODY_WHOLE_CHANGE} Add no revision log to the body or to a comment. ${PR_BODY_SCOPE}`;

// The resumed delta holds one short form of the body rule. It renders on every resumed delta turn
// with an open body-edit gate, not only while the body-edit mark is set.
const resumedPrBodyRule =
  "After each push, keep the pull request body and title describing the whole change against the base branch, never only the fix.";

// A body read through tool output can hold stderr or be cut, so both reads go straight to a file
// (issue #2096). The template read adds no trailing newline, so an unchanged round trip compares
// equal.

// Each command names `--repo`, so a scratch folder still resolves the repository (issue #2174).
const bodyReadRule = (platform) => {
  const windowsForms =
    platform === "win32"
      ? ' In cmd, run `gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul`, then check `%ERRORLEVEL%`. In PowerShell, run the cmd form through `cmd /c "gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul"`, then check `$LASTEXITCODE`.'
      : "";
  return `Read a PR or issue body to a file with stderr discarded. Use \`gh issue view <n> --repo <owner>/<repo>\` in place of \`gh pr view <pr> --repo <owner>/<repo>\` for an issue. In bash or sh, run \`gh pr view <pr> --repo <owner>/<repo> --json body --template "{{.body}}" > <file> 2>/dev/null\`, then check \`$?\`.${windowsForms} A nonzero status or a 0-byte file is a failed read: write nothing then, and report it.`;
};

const bodyWriteRule = (platform) => {
  const byteCounts =
    platform === "win32"
      ? "`wc -c < <file>`, `for %I in (<file>) do @echo %~zI` in cmd, or `(Get-Item <file>).Length` in PowerShell"
      : "`wc -c < <file>`";
  return `Count bytes with ${byteCounts}. Edit the file, then write it with \`gh pr edit <pr> --repo <owner>/<repo> --body-file <file>\`. Read the body back to a second file, and compare the byte counts before it reports success.`;
};

const bodyEditRule =
  "Use `gh issue edit <n> --repo <owner>/<repo>` in place of `gh pr edit <pr> --repo <owner>/<repo>` for an issue.";

// A Git diff can hide a line-ending change through attributes or conversion.
// The body-diff command reads both files as latin1 bytes and shows a carriage return as `\r`.
// The fallback uses stock byte tools: the POSIX `diff | cat -v` form shows `^M`. The Windows
// `fc.exe /b` form prints byte rows for aligned mismatches, and only a longer-file message
// for a length-only difference (issue #2099, ADR 0260).
export const BODY_DIFF_CHECK = "Check that only the target lines differ before the write.";

const NO_SHELL_BODY_EDIT_RULE =
  "This turn takes no body lock. Read the shared body right before the write and again after it. Restore only a line that the first read held and a valid re-read lacks. On a failed re-read, write nothing more and report it.";

const bodyDiffRule = (options) => {
  const forms = bodyDiffCommandForms(options);
  const lead =
    "Before the write, compare the first read with the edited file, line endings included. Keep the first read as `<first file>`.";
  const behavior =
    "The command prints the changed lines as `-` and `+` JSON-quoted lines with `\\r` visible and exits 0 only when the files are equal.";
  const fallback =
    "This run cannot render `body-diff` for its paths. In sh or Git Bash, run `cmp <first file> <edited file>` and `diff <first file> <edited file> | cat -v` to show `^M` carriage returns. In cmd or PowerShell, run `fc.exe /b <first file> <edited file>`, and both byte tools exit nonzero on any byte difference.";
  if (forms === null) {
    return lead + " " + fallback + " " + BODY_DIFF_CHECK;
  }
  const commands = forms
    .map(({ shell, command }) => "Run the `body-diff` command as " + shell + ": " + command + ".")
    .join(" ");
  return lead + " " + commands + " " + behavior + " " + BODY_DIFF_CHECK;
};

// A closing keyword inside a code span records no link, so the body must be read back.
const closingIssuesRule =
  "After you set or edit a pull request body that links an issue with a closing keyword, read `gh pr view <pr> --json closingIssuesReferences`. Fix the body until the issue is listed. When the PR base is not the default branch, GitHub lists no issue. Skip that read, and never report the empty list as a blocker. Name the manual close in `Notes`.";

// `git add -A` stages an unignored generated report, and the commit then carries it.
const stageOnlyNeededPathsRule =
  "Stage only the paths that the change needs, by name. Never stage with `git add -A`, `git add .`, or `git commit -a`. Before each commit, read `git diff --cached --stat`, and unstage any generated, cache, or test output file. When a run leaves untracked generated output that the repository does not ignore, report it in `Notes`, and do not commit it.";

// Under `push.default=matching`, a plain `git push` also pushes other local branches. Those are the
// branches that have a remote branch of the same name. A linked work tree shares such a default
// branch with the main checkout. A named refspec keeps the push on the PR branch.
const namedPushRule =
  "Push only with `git push -u origin <branch>`, which names the refspec, and never with a plain `git push`.";

// A fork run pushes to the remote that names the head repository, never to the base repository.
// The contributor commits stay: new commits go on top only, with no amend, squash, rebase, or
// force push.
const forkPushRuleWithRemote = (remote, headBranch) =>
  `Push only with \`git push -u ${remote} ${headBranch}\`, which names the fork remote and the head branch, and never to \`origin\` or the base repository. Keep the contributor commits: add new commits on top only, and never amend, squash, rebase, or force push.`;

// A fork run with no matching remote makes no push. The commit rule still holds.
const forkPushRuleNoRemote = (headBranch, headRepo) =>
  `Do not push: no remote of this work tree names the head repository ${headRepo}. Commit on ${headBranch} and report the missing remote. Keep the contributor commits: add new commits on top only, and never amend, squash, rebase, or force push.`;

// The resumed-turn copy of the fork push rule. It repeats the first-turn rule because a resumed
// delta carries no other push rule.
const forkResumedPushRuleWithRemote = (remote, headBranch) =>
  `Push only with \`git push -u ${remote} ${headBranch}\`, which names the fork remote and the head branch, and never to \`origin\` or the base repository. Keep the contributor commits: add new commits on top only, and never amend, squash, rebase, or force push.`;

// The resumed-turn copy for a fork with no matching remote.
const forkResumedPushRuleNoRemote = (headBranch, headRepo) =>
  `Do not push: no remote of this work tree names the head repository ${headRepo}. Commit on ${headBranch} and report the missing remote. Keep the contributor commits: add new commits on top only, and never amend, squash, rebase, or force push.`;

/**
 * The first-turn push rule of a fork run, or null for a base-repository run. A `--worker-no-shell`
 * run renders no push rule. The base-repository rule stays byte-identical.
 */
function forkFirstTurnPushRule(fork) {
  if (!fork || fork.isFork !== true) return null;
  if (typeof fork.remote === "string" && fork.remote !== "") {
    return forkPushRuleWithRemote(fork.remote, fork.headBranch);
  }
  return forkPushRuleNoRemote(fork.headBranch, fork.headRepo);
}

/**
 * The resumed-turn push rule of a fork run, or null for a base-repository run. A `--worker-no-shell`
 * run renders no push rule.
 */
function forkResumedPushRule(fork) {
  if (!fork || fork.isFork !== true) return null;
  if (typeof fork.remote === "string" && fork.remote !== "") {
    return forkResumedPushRuleWithRemote(fork.remote, fork.headBranch);
  }
  return forkResumedPushRuleNoRemote(fork.headBranch, fork.headRepo);
}

// A filter that cuts the hook output hides its warning or phase result, and a pipe can hide the
// exit code, so the result never reaches Checks.
const hookOutputRule =
  "Write the output of `git commit` or `git push` into a file, then print the exit code and the failing and summary lines. Do not pipe `git commit` or `git push` through a filter that cuts the hook output or hides its exit code. Report the hook result in Checks.";

// The body-edit rules render only for a run with a PR or an issue task.
// The locked path prints the diff during replace.
// The shell fallback carries the body-diff rule, which gives text instructions when the command cannot render.
// The shell worker body-lock and diff rules take the same path options as the test slot rule.
// The owner can edit the task issue during the run, so a worker edit that replaces text it does
// not own loses the new requirement. A fresh read before a non-append edit catches the difference,
// and a no-shell worker omits the body-lock and diff rules.
const taskIssueProtectionRule =
  "Before an edit that is not append-only of the issue that the task addresses, read the issue again and compare it with the issue text that you worked from. When lines that your edit does not own differ, write nothing and report the difference in `blockers`.";

const bodyEditRules = (options, workerNoShell = false) => {
  if (workerNoShell) return [BODY_DIFF_CHECK, NO_SHELL_BODY_EDIT_RULE, taskIssueProtectionRule];
  const platform = options?.platform ?? process.platform;
  const forms = bodyLockCommandForms(options);
  if (forms.read === null || forms.replace === null || forms.append === null) {
    return [
      bodyLockRule(options),
      bodyReadRule(platform),
      bodyWriteRule(platform),
      bodyEditRule,
      bodyDiffRule(options),
      taskIssueProtectionRule,
    ];
  }
  return [bodyLockRule(options), taskIssueProtectionRule];
};

const ISSUE_HASH = /(?<![A-Za-z0-9_])#\d+\b/;
const ISSUE_URL = /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+/;

// The tracker reads the same two pattern sources, so the gate and the tracker cannot drift.
export { ISSUE_HASH, ISSUE_URL };

/**
 * Reports whether the worker prompt renders the body-edit rules. The rules render when the run has
 * a PR or its init task names an issue as `#<digits>` or a GitHub issue URL.
 */
export function bodyEditRulesNeeded({ pr = null, task = null } = {}) {
  if (pr !== null && pr !== undefined) return true;
  if (typeof task !== "string") return false;
  return ISSUE_HASH.test(task) || ISSUE_URL.test(task);
}

// The PR rules that the first turn carries, in the order that it prints them. A
// `--worker-no-shell` worker keeps only the content rules.
const prTurnRules = (options, bodyEdit, workerNoShell, fork = null) => {
  const forkPush = workerNoShell ? null : forkFirstTurnPushRule(fork);
  return [
    ...(workerNoShell ? [] : [forkPush ?? namedPushRule, hookOutputRule]),
    prBodyRule,
    ...(bodyEdit ? bodyEditRules(options, workerNoShell) : []),
    ...(bodyEdit && !workerNoShell ? [closingIssuesRule] : []),
    commitLinkRule,
    ...(workerNoShell ? [] : [commitMessageRule, stageOnlyNeededPathsRule]),
  ];
};

// A junction to another checkout's `node_modules` lets `vp` rewrite that checkout's links.
const ownNodeModulesRule =
  "Use the own `node_modules` of this work tree, which the parent installed before the first dispatch. Never link or junction the `node_modules` of another checkout into this work tree, and never run an install in another checkout.";

// An absolute path can name another checkout, so an edit must stay under the run work tree root.
const workTreeEditRule =
  "Edit, create, and delete files only under the run work tree. Before an edit with an absolute path, check that the path starts with the work tree root. A path that a tool returns for another checkout maps to the same relative path in the run work tree.";

// A program can act on a target outside the work tree when its own path stays inside it. The rule
// names system and host targets, applies when a command runs the script, and leaves only the writes
// that Git, the test slot wrapper, the body lock, and a tool cache make to their own locations out.
const programTargetRule =
  "A script or program whose targets include a system or host path, such as a cleanup script for a temporary or home directory, runs only after every such target is redirected into the turn temporary directory or the run work tree. Never run it against its real system or host targets. The rule also holds when a test suite or another command runs that script. It does not cover the writes that Git, the test slot wrapper, and the body-lock command make to their own repository metadata or lock files, or the writes of a tool to its own default cache.";

// A restore in another checkout can discard an uncommitted change of the user.
const foreignCheckoutEditRule =
  "If an edit lands in another checkout, report the paths in the report record and stop. Never restore or discard a file there. A restore can discard an uncommitted change of the user.";

// Every turn runs with a private temporary directory that the runtime removes, unless its creation
// fails and the turn uses the inherited directory (ADR 0047, ADR 0068) or stops (ADR 0426).
// A literal `/tmp` path in Git Bash resolves to the inherited directory, which that removal does not
// cover, so a scratch file there outlives the turn and shows up as an `inheritedTmpdirEntries`
// entry of the worker envelope. The reviewer prompt carries the same rule.
// A literal `/tmp` path stays forbidden even when TMPDIR names another directory, because another
// run can hold the same name. The runtime reports such a write on POSIX as a
// `literal-tmp/` entry when the inherited directory is another path.
const tmpdirRule = (options) =>
  tempPathRule(
    "work tree",
    ", such as `/tmp`. Never write a literal `/tmp` path, even when TMPDIR names another directory. Another run can hold the same name",
    options,
  );

// A background shell task can outlive the foreground bound, so its result never reaches `Checks`.
const longSuiteRule =
  "Never end the turn while a command that you started is still running. When a test command can outlive the shell tool bound of the harness, such as the 10-minute Claude Code bound, rely on the required CI checks and report the local suite as not run in `Checks`; never move it to the background.";

// A worker that waits on CI outlives its turn timeout after the push, and its work is already done.
const ciWaitRule =
  "Never wait for CI with an unbounded command, such as `gh pr checks --watch`. The run waits for the required checks outside the worker turn with `role wait-checks`, where the run permits it. A worker that must read CI, for example for a flaky check, uses a bounded read.";

// A resumed delta turn gets no preamble, so it never learns which temporary directory is current.
// Creation can fail and leave the inherited directory, so the directory can change between turns.
// A reused temporary path can name one that is already gone.
const laterTurnTmpdirRule =
  "The temporary directory that `TMPDIR`, `TEMP`, or `TMP` names can change between turns, so read it again on each turn, and never reuse a temporary path from an earlier turn.";

// The runtime removes the private turn directory after the turn, so an artifact that a worker
// reports there as kept for later use is gone before the next turn reads it. The first turn
// carries the rule (issue #2183).
const turnArtifactRule =
  "Name a durable path outside the private turn directory for an artifact that must outlive the turn. Use a path that the task or the parent names. Never report an artifact under the directory that `TMPDIR`, `TEMP`, or `TMP` names as kept for later use. If no durable path was named, ask the parent for a durable path in the report record.";

// A resumed delta turn restates the report keys and order in one sentence before the record.
// A child can drop `conclusion` and `why` even when the full block follows (issue #2156).
// The order comes from the first-turn template, so the sentence adds no second copy of the rule.
const listWithAnd = (items) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

const resumedReportLead = () => {
  const body = `one report record in the tagged fenced block, with the keys in this order: ${listWithAnd(
    jsonReportKeys.map((key) => `\`${key}\``),
  )}`;
  return `This turn continues an earlier worker session. End your response with ${body}.`;
};

/**
 * `firstTurn` adds the full preamble and rules, and a delta restates the report and first-turn rules line.
 * `task` adds the init task block on a full turn, and `slotOptions` sets the `testSlotRule` Node and CLI paths.
 * A PR, or an init task that names an issue as #<digits> or a GitHub issue URL, opens the body-edit gate.
 * An open gate adds the short PR-body rule to every delta, and a full turn renders the body-edit rules when the gate is open.
 * A pending mark also adds the body-edit rules and, with a shell, the closing-issues rule.
 * A `workerNoShell` run omits shell rules and keeps the file, content, and report rules.
 */
export function workerPrompt(
  prompt,
  firstTurn = false,
  task = null,
  slotOptions = {},
  workerNote = null,
  run = {},
  // A fresh-session checkpoint and the trigger that started the session (ADR 0255), or null.
  checkpoint = null,
  checkpointTrigger = null,
) {
  const bodyEdit = bodyEditRulesNeeded({ pr: run?.pr ?? null, task: run?.task ?? task });
  const workerNoShell = run?.workerNoShell === true;
  const turnLimit = workerTurnLimitRule(run?.timeout);
  const resumedTurnLimit = workerTurnLimitRule(run?.timeout, { resumed: true });
  const platform = slotOptions?.platform ?? process.platform;
  const reportRules = jsonReportBlock;
  if (!firstTurn) {
    // A resumed delta conversation holds the first-turn rules. The delta restates the report record
    // because a worker drifts from it as the conversation grows. The lead also names the
    // record keys in order (issue #2156). A resumed delta turn with the pending mark and open gate
    // carries the body-edit rules from the full-turn builder. A shell turn also carries the
    // closing-issues rule.
    const pendingBodyEditRules =
      bodyEdit && run?.bodyEditRulesPending === true
        ? [
            ...bodyEditRules(slotOptions, workerNoShell),
            ...(workerNoShell ? [] : [closingIssuesRule]),
          ]
        : null;
    const resumedBlock = workerNoShell
      ? `- ${outputRule({ lineRangeOnly: true })}`
      : `${laterTurnTmpdirRule}\n\n- ${outputRule()}`;
    const pendingBlock =
      pendingBodyEditRules === null ? "" : `\n\n- ${pendingBodyEditRules.join("\n- ")}`;
    const forkResumed = workerNoShell ? null : forkResumedPushRule(run?.fork ?? null);
    return escapeLineSeparators(`${prompt}
${workerNote === null ? "" : `\n${workerNote}\n`}
${checkpointBlock(checkpoint, checkpointTrigger)}${resumedBlock}${resumedTurnLimit === null ? "" : `\n\n- ${resumedTurnLimit}`}${forkResumed === null ? "" : `\n\n- ${forkResumed}`}${bodyEdit ? `\n\n- ${resumedPrBodyRule}` : ""}${pendingBlock}

The first-turn rules still hold.

${resumedReportLead()}

${reportRules}`);
  }

  const lines = [
    "You are the implementation agent (worker) in an automated loop.",
    "Your role:",
    "- Implement the requested changes.",
    ...(workerNoShell
      ? ["- Verify by reading, and report each check that needs a shell as not run in `checks`."]
      : [
          "- Run tests, checks, and verifications to confirm correctness.",
          "  If the CLI refuses a command, never report it as run. Name the refusal in Checks and Blockers.",
        ]),
    `- ${outputRule({ lineRangeOnly: workerNoShell })}`,
    ...(workerNoShell
      ? []
      : [
          `- ${testSlotRule(slotOptions)}`,
          `- ${redRunRule(slotOptions)}`,
          `- ${hookTestSlotRule(slotOptions)}`,
          `- ${longSuiteRule}`,
          `- ${ciWaitRule}`,
        ]),
    ...(turnLimit === null ? [] : [`- ${turnLimit}`]),
    `- ${unnamedHostRule({ namesHost: true })}`,
    ...(!workerNoShell && run?.workerNoBrowser !== true ? [`- ${localBrowserRule}`] : []),
    ...(workerNoShell
      ? []
      : [
          `- ${ownNodeModulesRule}`,
          `- ${probeCopyRule("work tree", { platform })}`,
          "- For PR work, the dispatcher names the PR branch or tells you to find it. Commit your change on that\n  branch and push it, so the reviewer sees a committed head and the PR head\n  matches that commit. A task is PR work when its change is delivered on a pull\n  request.",
        ]),
    ...prTurnRules(slotOptions, bodyEdit, workerNoShell, run?.fork ?? null).map(
      (rule) => `- ${rule}`,
    ),
    ...(workerNoShell
      ? []
      : [
          "- For PR work, before the report record, `git status --porcelain` must be empty, ignored files aside. Commit or discard every change, and name in Notes any change that you keep on purpose.",
        ]),
    "",
    "- The work tree this turn runs in belongs to the parent. Never remove, move, or\n  switch it, and leave it in place after the push. Every later turn of\n  this run targets the same `--cwd`.",
    `- ${workTreeEditRule}`,
    ...(workerNoShell ? [] : [`- ${programTargetRule}`]),
    `- ${foreignCheckoutEditRule}`,
    "- Report what changed, what was verified, and state any disagreements with evidence.",
    '- State every result the parent needs, such as findings, drafts, decisions, and open questions in `notes`, inside the report record, in full in its field. The one exception is quoted or multi-paragraph text, which goes before the record with one field that refers to it. The report-record rule below states it. Never refer to any other text outside the record, for example "the decisions above". The parent reads only the record.',
    "- Start no background watcher, Monitor, or poller. Wait for each result in the foreground.",
    ...(workerNoShell
      ? []
      : [
          `- ${tmpdirRule({ platform })}`,
          `- ${tempRemovalRule("work tree", " A PR body file in the system temporary directory is one example.", { turnDirectory: true })}`,
        ]),
    `- ${turnArtifactRule}`,
    ...(workerNoShell ? [] : [`- ${processRule}`]),
    `- ${secretFileRule}`,
    ...(workerNoShell ? [] : [`- ${githubCredentialRule}`]),
    ...(workerNoShell ? [] : [`- ${privateRepoFileRule}`]),
    "- If a late event arrives after the report record, end again with the report record for the whole turn. The parent reads only your last message.",
    "- You do NOT decide when the loop ends.",
    "",
    reportRules,
    "",
    `${initTaskBlock(task)}${checkpointBlock(checkpoint, checkpointTrigger)}${workerNote === null ? "" : `\n${workerNote}\n`}${
      workerNoShell
        ? ""
        : `${targetedRunRule(slotOptions)}

${fullSuiteRule(slotOptions)}

`
    }Instructions:
${prompt}`,
  ];
  return escapeLineSeparators(lines.join("\n").trim());
}
