import { escapeLineSeparators } from "./escape.mjs";
import {
  bodyLockRule,
  fullSuiteRule,
  hookTestSlotRule,
  initTaskBlock,
  jsonReportBlock,
  jsonReportKeys,
  nullDeviceAndProbePlacementRule,
  PR_BODY_SCOPE,
  probeCopyRule,
  processRule,
  redRunRule,
  reportBlock,
  reportLabelOrder,
  secretFileRule,
  targetedRunRule,
  tempPathRule,
  tempRemovalRule,
  testSlotRule,
  unnamedHostRule,
} from "./rules.mjs";

// A closing keyword in a commit message closes the issue at merge, even after the PR body changes
// to `Refs`.
const commitLinkRule =
  "Link an issue only in the pull request body or the Development panel. Never put a closing keyword, such as `Closes`, `Fixes`, or `Resolves`, in a commit message.";

const prBodyRule = `After each push, if the branch has an open pull request, update the pull request body in place so that it describes the pushed head. Update the pull request title in place so that it describes the same head. Add no revision log to the body or to a comment. ${PR_BODY_SCOPE}`;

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

// A human or a writer that does not take the body lock can still race, so the read-back restores
// what the first read held. A failed or empty re-read makes every item look missing, so the restore
// runs only after a re-read that passes the same check as the first read. An append-only edit takes
// the append form instead, which runs the same restore in the CLI.
export const bodyRestoreRule =
  "For an edit that is not append-only, the body lock removes the race only between writers that take it. After the write, restore any item that the first read held and the re-read lacks, because a human edit or a writer that does not take the lock still races. Check the re-read the same way as the first read: a nonzero exit status or a 0-byte re-read file is a failed re-read. On a failed re-read, restore nothing, write nothing more, and report the failure. A restore runs only after a re-read that passed the check, and it re-adds only the items that the first read held and that valid re-read lacks.";

// A Git diff can hide a line-ending change through attributes or conversion, so the compare
// reads both files as bytes with Node. The output shows a carriage return as `\r` (issue #2099).
const bodyDiffRule =
  "Before the write, compare the first read with the edited file, line endings included. Keep the first read as `<first file>`. Run `node -e \"const fs=require('fs');const [a,b]=process.argv.slice(1);const lines=(s)=>{const v=s.split(/(?<=\\n)/);if(v[v.length-1]==='')v.pop();return v};const x=lines(fs.readFileSync(a,'latin1'));const y=lines(fs.readFileSync(b,'latin1'));let i=0;while(i<x.length&&i<y.length&&x[i]===y[i])i++;let j=0;while(j<x.length-i&&j<y.length-i&&x[x.length-1-j]===y[y.length-1-j])j++;const xm=x.slice(i,x.length-j);const ym=y.slice(i,y.length-j);if(xm.length>0||ym.length>0){for(const l of xm)console.log('-'+JSON.stringify(l));for(const l of ym)console.log('+'+JSON.stringify(l));process.exitCode=1}\" <first file> <file>`. The script prints the changed lines with `\\r` and exits 0 only when the files are equal. Check that only the target lines differ before the write.";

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
const matchingPushNote =
  "Under `push.default=matching`, a plain `git push` also pushes each local branch with a same-name remote branch, such as the default branch.";

// A filter that cuts the hook output hides its warning or phase result, so the result never reaches
// Checks.
const hookOutputRule =
  "Never pipe `git commit` or `git push` through a filter that cuts the hook output, such as `tail` or `head`. Keep the full output of a commit or push hook, or at least its failing and summary lines. Report the hook result in Checks.";

// The PR rules that every turn repeats, in the order that the first turn prints them. The body
// lock rule renders the CLI command, so it takes the same path options as the test slot rule.
const prTurnRules = (options) => {
  const platform = options?.platform ?? process.platform;
  return [
    namedPushRule,
    matchingPushNote,
    hookOutputRule,
    prBodyRule,
    bodyLockRule(options),
    bodyReadRule(platform),
    bodyWriteRule(platform),
    bodyRestoreRule,
    bodyEditRule,
    bodyDiffRule,
    closingIssuesRule,
    commitLinkRule,
    stageOnlyNeededPathsRule,
  ];
};

// The pnpm dependency check also defaults to install in the run work tree.
// A worker command there can run the project lifecycle scripts.
const pnpmRunRule =
  "A `pnpm run` or `pnpm exec` in the run work tree must not install. Set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=warn` for the command, or call the installed binary directly.";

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
  "If an edit lands in another checkout, report the paths in the closing block and stop. Never restore or discard a file there. A restore can discard an uncommitted change of the user.";

// Every turn runs with a private temporary directory that the runtime removes, unless its creation
// fails and the turn uses the inherited directory (ADR 0047, ADR 0068).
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

// `Verification:` is not a report label, so reasons placed there leave the required `Why:` label
// absent, and the report parses to null. A prose or bold-lead list repeats the omission, so every
// turn carries the rule.
const reasonsUnderWhyRule =
  "Put the reasons under `Why:`, never under another heading such as `Verification:`.";

// With no `Conclusion:` line, the runtime takes the nearest plain prose line above the first report
// label as `Conclusion`; a bold-lead narration paragraph alone supplies none, and the report is null.
// The order rule names both `Conclusion:` and `Why:`, because the block reads them first and a
// worker wrote them after the other labels (issue #2069).
const conclusionFirstRule =
  "The block must open with the `Conclusion:` line, then the `Why:` line, before `Blockers:`, `Checks:`, `Notes:`, and `Deferred:`. State a requested value, such as a head SHA or a PR number, inside a label line of the block, never on a line of its own.";

// A later turn resumes the same session and gets no preamble, so it never learns which temporary
// directory is current. Creation can fail and leave the inherited directory, so the directory can
// change between turns, and a reused temporary path can name one that is already gone.
const laterTurnTmpdirRule =
  "The temporary directory that `TMPDIR`, `TEMP`, or `TMP` names can change between turns, so read it again on each turn, and never reuse a temporary path from an earlier turn.";

// A resumed session can hold a conversation that started before the turn-directory clause, so every
// later turn repeats the complete rule next to the temporary-path rule.
const laterTurnTempRemovalRule =
  "Never remove the directory that `TMPDIR`, `TEMP`, or `TMP` names, or an entry in it that the coding tool or the runtime created. Put your own scratch files in a subdirectory of it that you create and remove only that subdirectory, or, when you cannot create it, put the scratch files directly in that directory and remove only those files. The runtime removes only the private turn directory that it created.";

// The runtime removes the private turn directory after the turn, so an artifact that a worker
// reports there as kept for later use is gone before the next turn reads it. A resumed turn gets no
// preamble, so every turn carries the rule (issue #2183).
const turnArtifactRule =
  "Name a durable path outside the private turn directory for an artifact that must outlive the turn. Use a path that the task or the parent names. Never report an artifact under the directory that `TMPDIR`, `TEMP`, or `TMP` names as kept for later use. If no durable path was named, ask the parent for a durable path in the closing block.";

// A resumed turn restates the labels and their order in one sentence before the block, because a
// child can drop `Conclusion` and `Why` even when the long block follows (issue #2156). The
// order comes from the first-turn template, so the sentence adds no second copy of the rule.
const listWithAnd = (items) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

const resumedReportLead = (reportFormat) => {
  const body =
    reportFormat === "json"
      ? `one report record in the tagged fenced block, with the keys in this order: ${listWithAnd(
          jsonReportKeys.map((key) => `\`${key}\``),
        )}`
      : `the closing block, with the labels in this order: ${listWithAnd(
          reportLabelOrder.map((label) => `\`${label}:\``),
        )}`;
  return `This turn continues an earlier worker session. End your response with ${body}.`;
};

/**
 * Builds a worker turn prompt. `firstTurn` adds the full preamble. A later turn gets a shorter
 * prompt with the rules that its conversation still needs. `task` adds the init task block.
 * `slotOptions` overrides the Node and CLI paths of the slot rules, as `testSlotRule`
 * accepts. `reportFormat` selects the report prompt: the Markdown block for `markdown`, and the
 * tagged JSON record for `json` (ADR 0190, decision 5). A resumed turn restates the report label
 * order from the same template, and a first turn or a rerun as a first turn carries no restatement.
 */
export function workerPrompt(
  prompt,
  firstTurn = false,
  task = null,
  slotOptions = {},
  reportFormat = "markdown",
  workerNote = null,
) {
  const platform = slotOptions?.platform ?? process.platform;
  const reportRules =
    reportFormat === "json"
      ? jsonReportBlock
      : `${conclusionFirstRule}

${reasonsUnderWhyRule}

${reportBlock}`;
  const markdownBullets =
    reportFormat === "json"
      ? ""
      : `- ${reasonsUnderWhyRule}
- ${conclusionFirstRule}
`;
  const firstReportRules = reportFormat === "json" ? jsonReportBlock : reportBlock;
  if (!firstTurn) {
    // A later turn can commit and push a fix with no preamble yet. So it repeats the push,
    // hook-output, PR-body, closing-issues, commit-link, staging, temporary-path,
    // temporary-removal, and closing-block rules. It repeats the closing block because a worker
    // drifts from it as the conversation grows. The rules also name the `Conclusion:` line as
    // its first line, and the lead restates the label order before the block (issue #2156).
    return escapeLineSeparators(`${prompt}
${workerNote === null ? "" : `\n${workerNote}\n`}
${fullSuiteRule(slotOptions)}

${targetedRunRule(slotOptions)}

${prTurnRules(slotOptions).join("\n\n")}

${laterTurnTmpdirRule}

${nullDeviceAndProbePlacementRule({ platform })}

${laterTurnTempRemovalRule}

${turnArtifactRule}

${resumedReportLead(reportFormat)}

${reportRules}`);
  }

  return escapeLineSeparators(
    `
You are the implementation agent (worker) in an automated loop.
Your role:
- Implement the requested changes.
- Run tests, checks, and verifications to confirm correctness.
  If the CLI refuses a command, never report it as run. Name the refusal in Checks and Blockers.
- ${testSlotRule(slotOptions)}
- ${redRunRule(slotOptions)}
- ${hookTestSlotRule(slotOptions)}
- ${longSuiteRule}
- ${ciWaitRule}
- ${unnamedHostRule({ namesHost: true })}
- ${ownNodeModulesRule}
- ${probeCopyRule("work tree", { platform })}
- ${pnpmRunRule}
- For PR work, the dispatcher names the PR branch. Commit your change on that
  branch and push it, so the reviewer sees a committed head and the PR head
  matches that commit. A task is PR work when its change is delivered on a pull
  request.
- ${prTurnRules(slotOptions).join("\n- ")}
- For PR work, before the closing block, \`git status --porcelain\` must be empty, ignored files aside. Commit or discard every change, and name in Notes any change that you keep on purpose.
- The work tree this turn runs in belongs to the parent. Never remove, move, or
  switch it, and leave it in place after the push. Every later turn of
  this run targets the same \`--cwd\`.
- ${workTreeEditRule}
- ${programTargetRule}
- ${foreignCheckoutEditRule}
- Report what changed, what was verified, and state any disagreements with evidence.
- State every result the parent needs, such as findings, drafts, decisions, and open questions, inside the closing block, in full on its label line. The one exception is quoted or multi-paragraph text, which goes before the block with one label that refers to it. The closing-block rule below states it. Never refer to any other text outside the block, for example "the decisions above". The parent reads only the block.
- Start no background watcher, Monitor, or poller. Wait for each result in the foreground.
- ${tmpdirRule({ platform })}
- ${tempRemovalRule("work tree", " A PR body file in the system temporary directory is one example.", { turnDirectory: true })}
- ${turnArtifactRule}
- ${processRule}
- ${secretFileRule}
- If a late event arrives after the closing block, end again with the closing block for the whole turn. The parent reads only your last message.
${markdownBullets}- You do NOT decide when the loop ends.

${firstReportRules}

${initTaskBlock(task)}${workerNote === null ? "" : `\n${workerNote}\n`}${targetedRunRule(slotOptions)}

${fullSuiteRule(slotOptions)}

Instructions:
${prompt}
`.trim(),
  );
}
