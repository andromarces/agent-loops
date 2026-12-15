import { access } from "node:fs/promises";
import { expect, test } from "vite-plus/test";
import { parseReportBlock } from "../../src/lib/report.mjs";
import { reviewerPrompt } from "../../src/prompts/reviewer.mjs";
import { bodyLockRule } from "../../src/prompts/rules.mjs";
import { workerPrompt } from "../../src/prompts/worker.mjs";
import {
  BYTE_COUNT_TIMING_CLAUSE,
  NAMED_TARGET,
  READ_BACK_CLAUSE,
  commitTargets,
  expectNoNegatedByteCountCompare,
  expectNoNegation,
  expectNoOptionalByteCountCompare,
  expectRule,
} from "./orchestrator-helpers.mjs";

// A label line at column 0, for example
// `Checks: the commands that ran and their results, or "none". One line.`
const LABEL_LINE = /^([A-Z][A-Za-z]*):\s/;

// The closing block template the prompt renders: the lines from the
// `Conclusion:` label through `Deferred:`, including the blank line between
// label groups. Label text in the role bullets or in the task cannot stand in
// for a label the block dropped.
function closingBlockTemplate(prompt) {
  const lines = prompt.split("\n");
  const start = lines.findIndex((line) => /^Conclusion:\s/.test(line));
  const end = lines.findLastIndex((line) => line.startsWith("Deferred:"));
  if (start === -1 || end < start) {
    throw new Error("the worker prompt renders no closing block template");
  }
  return lines.slice(start, end + 1).join("\n");
}

// A worker response written to the closing block: each label line holds the
// value the caller supplies, and every other line of the template is kept as
// written, so the sample parses under the same rules the prompt describes.
function workerResponse(block, values = {}) {
  return block
    .split("\n")
    .map((line) => {
      const label = LABEL_LINE.exec(line)?.[1];
      return label ? `${label}: ${values[label] ?? `${label} value.`}` : line;
    })
    .join("\n");
}

// Usefulness: verifies the first worker turn asks for the closing report block
// (conclusion, why, blockers) plus the optional notes and deferred labels, so
// the orchestrator receives reasoning and out-of-scope items, not only an
// outcome (issue #49, issue #214).
test("first worker turn requires the closing report block", () => {
  const prompt = workerPrompt("do the task", true);
  expect(prompt).toContain("do the task");
  expect(prompt).toContain("Conclusion:");
  expect(prompt).toContain("Why:");
  expect(prompt).toContain("Blockers:");
  expect(prompt).toContain("Notes:");
  expect(prompt).toContain("Deferred:");
});

// Usefulness: acceptance #1601: a Claude worker put the reasons under an unlabeled `Verification:` heading, so the first-turn preamble names `Why:` as their place.
test("first worker turn puts the reasons under Why and not another heading", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Put the reasons under `Why:`, never under another heading such as `Verification:`.",
  );
});

// Usefulness: acceptance #1613 item 1: a Claude worker on a later turn put the reasons in prose
// and bold-lead lists, so the block parsed to null for the missing `Why:` label. Every later turn
// now repeats the rule that #1601 pinned for the first turn.
test("later worker turns put the reasons under Why and not another heading", () => {
  const prompt = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Put the reasons under `Why:`, never under another heading such as `Verification:`.",
  );
});

// Usefulness: verifies a worker response written to the closing block the
// prompt renders carries a Checks value the parser reads into report.checks, so
// a worker reports the commands it ran and their results instead of leaving the
// orchestrator with a null checks field. The sample comes from the block alone,
// so a reword of the block keeps the assertion and a Checks label the block
// drops or renames fails it even when the word appears elsewhere in the prompt
// (issue #310, issue #318).
test("a worker response written to the prompt block parses a Checks value", () => {
  const block = closingBlockTemplate(workerPrompt("do the task", true));
  const report = parseReportBlock(workerResponse(block, { Checks: "pnpm test passed" }));
  expect(report).not.toBeNull();
  expect(report.checks).toBe("pnpm test passed");
});

// The commit instruction on the supplied branch, with BRANCH standing in for the
// branch the task supplied, so the rule may name it or point at it.
const COMMIT_ON_SUPPLIED_BRANCH =
  /commit[^.;]{0,60}?\b(?:on|onto)\s+(?:(?:the|that|this|your)\s+branch|BRANCH)/i;

/** Asserts the rule commits and pushes on the branch the dispatcher supplied. */
function expectBranchTargets(text, branch) {
  // The dispatcher supplies the branch, so the prompt must carry it.
  expect(text).toContain(branch);
  const flat = text.replace(/\s+/g, " ");
  // The commit instruction targets the supplied branch, named outright or pointed
  // at, and the push follows the commit, so dropping either fails.
  expect(flat, "the rule states no commit on the supplied branch").toMatch(
    new RegExp(COMMIT_ON_SUPPLIED_BRANCH.source.replace("BRANCH", branch), "i"),
  );
  expect(flat, "the rule states no push instruction").toMatch(/commit[^.;]{0,120}?\bpush\b/i);
  for (const target of commitTargets(flat)) {
    // A back-reference points at the supplied branch; a name of its own fails.
    expect(
      target === branch || !NAMED_TARGET.test(target),
      `the rule commits on ${target}, not the supplied branch`,
    ).toBe(true);
  }
}

// Usefulness: verifies the first worker turn tells the worker to commit and push
// on the branch the dispatcher supplied, so the commit lands where the reviewer
// will look and the PR head matches the reviewed head. The prompt is built with a
// unique sentinel branch, so a target naming any other branch, including a bare
// `main` or `origin/main`, fails (issue #252, issue #328).
test("first worker turn commits and pushes on the branch the dispatcher named", () => {
  const branch = "sentinel/328-branch-under-test";
  expectBranchTargets(workerPrompt(`land the change on ${branch}`, true), branch);
});

// Usefulness: verifies the first worker turn states that the work tree belongs to
// the parent and must not be removed, moved, or switched, so a worker cannot
// leave every later dispatch of that run targeting a path with no checkout
// (issue #327).
test("first worker turn states that the work tree belongs to the parent", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "The work tree this turn runs in belongs to the parent. Never remove, move, or switch it,",
  );
});

// Usefulness: acceptance #1494: a worker turn that edited the main checkout instead of its own
// work tree left the run's work tree clean and changed another checkout. The rule keeps every
// edit, creation, and deletion in the run work tree, and maps a path from another checkout back.
test("first worker turn limits every edit to the run work tree", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain("Edit, create, and delete files only under the run work tree.");
  expect(prompt).toContain(
    "Before an edit with an absolute path, check that the path starts with the work tree root.",
  );
  expect(prompt).toContain(
    "A path that a tool returns for another checkout maps to the same relative path in the run work tree.",
  );
});

// Usefulness: acceptance #2208: a worker ran a scratch host cleanup script whose deletion target stayed on the real host temporary directory, so the rendered rule redirects every such target and also holds when a test suite runs the script.
test("first worker turn bounds a program it runs to the turn temporary directory and the run work tree", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "A script or program whose targets include a system or host path, such as a cleanup script for a temporary or home directory, runs only after every such target is redirected into the turn temporary directory or the run work tree.",
  );
  expect(prompt).toContain("Never run it against its real system or host targets.");
  expect(prompt).toContain(
    "The rule also holds when a test suite or another command runs that script.",
  );
  expect(prompt).toContain(
    "It does not cover the writes that Git, the test slot wrapper, and the body-lock command make to their own repository metadata or lock files, or the writes of a tool to its own default cache.",
  );
});

// Usefulness: acceptance #1551: a worker whose edit landed in another checkout restored the files
// there, which can discard an uncommitted change of the user, and its own envelope named no path.
// The rule reports the paths and stops, and never restores or discards a file in another checkout.
test("first worker turn reports an edit that landed in another checkout and never restores it", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "If an edit lands in another checkout, report the paths in the closing block and stop.",
  );
  expect(prompt).toContain(
    "Never restore or discard a file there. A restore can discard an uncommitted change of the user.",
  );
});

// Usefulness: verifies the first worker turn forbids a background watcher and
// requires the closing block for the whole turn as the last message after a late
// event, so the one message the runtime parses never describes only the event
// (issue #433).
test("first worker turn keeps the closing block as the last message", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain("Start no background watcher, Monitor, or poller.");
  expect(prompt).toContain(
    "If a late event arrives after the closing block, end again with the closing block for the whole turn.",
  );
});

// Usefulness: verifies requirement "a later worker turn states the closing block format" (issue
// #1118): a Claude worker drifted from the block on turns 4 to 10 of one run and returned a null
// report, and the first-turn preamble is far back in that conversation. The reviewer prompt repeats
// the block on every turn.
test("later worker turns state the closing block format", () => {
  const prompt = workerPrompt("fix the reviewer finding", false);
  const block = closingBlockTemplate(prompt);
  expect(prompt).toContain("A bold heading line that groups a dash list");
  const report = parseReportBlock(workerResponse(block, { Deferred: "none" }));
  expect(report).not.toBeNull();
  expect(report.deferred).toBe("none");
});

// Usefulness: verifies issue #2156 — a resumed Claude worker turn dropped Conclusion and Why
// although the prompt still carried the long block. The resumed turn now restates the label order
// from the first-turn template before the block, so the labels come first and in one order.
test("a resumed worker turn restates the closing block labels in order", () => {
  const prompt = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  const lead = "This turn continues an earlier worker session.";
  expect(prompt).toContain(lead);
  const restatement = prompt.slice(prompt.indexOf(lead));
  const labels = ["`Conclusion:`", "`Why:`", "`Blockers:`", "`Checks:`", "`Notes:`", "`Deferred:`"];
  let previous = -1;
  for (const label of labels) {
    const at = restatement.indexOf(label);
    expect(at, `${label} is absent or out of order`).toBeGreaterThan(previous);
    previous = at;
  }
});

// Usefulness: verifies issue #2156 for a json run — the resumed turn restates the record keys in
// order instead of the Markdown labels, so a resumed child keeps the tagged record shape.
test("a resumed worker turn restates the json report record keys in order", () => {
  const prompt = workerPrompt("fix the reviewer finding", false, null, {}, "json");
  // Read only the restatement line, so the keys in the template below cannot satisfy the check.
  const restatement = prompt
    .split("\n")
    .find((line) => line.startsWith("This turn continues an earlier worker session."));
  expect(restatement, "the resumed json restatement is absent").toBeDefined();
  expect(prompt).toContain("```agent-loop-report");
  const keys = ["`conclusion`", "`why`", "`blockers`", "`checks`", "`notes`", "`deferred`"];
  let previous = -1;
  for (const key of keys) {
    const at = restatement.indexOf(key);
    expect(at, `${key} is absent from the restatement or out of order`).toBeGreaterThan(previous);
    previous = at;
  }
});

// Usefulness: verifies issue #2156 — a turn rerun as a first turn after a missing session keeps
// its preamble and gets no resumed restatement, so the format is stated once.
test("a worker turn rerun as a first turn gets no resumed restatement", () => {
  const prompt = workerPrompt("do the task", true);
  expect(prompt).toContain("You are the implementation agent (worker)");
  expect(prompt).not.toContain("This turn continues an earlier worker session.");
});

// Usefulness: verifies the issue #1380 rule reaches the first worker turn and every later one. A
// Claude worker indented a list under a label and repeated the label, so the block parsed to null.
// The later turn repeats reportBlock, so the next prompt to that child carries the rule again.
test("worker turns repeat the indented-list and single-label rule", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("do the task", firstTurn).replace(/\s+/g, " ");
    expect(prompt).toContain("Each label appears once");
    expect(prompt).toContain(
      "An indented dash list directly under a label with no parent item above it makes the block unparseable",
    );
  }
});

// Usefulness: verifies the issue #1386 rule reaches the first worker turn and every later one. A
// Claude worker wrote a bold-lead paragraph with its own dash list between `Why:` and `Blockers:`,
// and the block parsed to null. The later turn repeats reportBlock, so the next prompt to that
// child carries the rule again (issue #1118).
test("worker turns repeat the bold-lead paragraph rule", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("do the task", firstTurn).replace(/\s+/g, " ");
    expect(prompt).toContain("A paragraph holds a bold lead and more prose on the same line.");
    expect(prompt).toContain(
      "Under a `Label:` line, its own dash list between two labels makes the block unparseable: put the paragraph and its list under one label.",
    );
  }
});

// Usefulness: verifies the issue #1532 rule reaches the first worker turn and every later one. A
// Claude worker quoted the PR body text between `Why:` and `Blockers:`, and the block parsed to
// null. The later turn repeats reportBlock, so the next prompt to that child carries the rule again.
test("worker turns repeat the quoted-text placement rule", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("do the task", firstTurn).replace(/\s+/g, " ");
    expect(prompt).toContain(
      "Put quoted or multi-paragraph text before the closing block, not inside it",
    );
    expect(prompt).toContain("refer to it from one label with a short line");
  }
});

// Usefulness: verifies a worker prompt states that a table makes the block unparseable.
// It checks the first and later turns, and keeps the tabular-data rule (issue #1359).
test("worker turns state that the closing block holds no Markdown table", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("do the task", firstTurn).replace(/\s+/g, " ");
    expect(prompt).toContain("The block holds no Markdown table: a table makes it unparseable.");
    expect(prompt).toContain("Put tabular data in `- ` items, one row per item.");
  }
});

// Usefulness: verifies requirement "a later worker turn names `Conclusion:` as the required first
// line of the block and keeps requested values inside it" (issue #1179): a Claude worker opened
// three later turns with a prose sentence, wrote no `Conclusion:` line, and put `PR number:` and
// `Pushed head SHA:` lines after `Deferred:`, so each report parsed to null. The block template alone
// did not prevent that.
test("later worker turns name Conclusion as the required first line of the block", () => {
  const prompt = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "The block must open with the `Conclusion:` line, then the `Why:` line, before `Blockers:`, `Checks:`, `Notes:`, and `Deferred:`.",
  );
  expect(prompt).toContain(
    "State a requested value, such as a head SHA or a PR number, inside a label line of the block, never on a line of its own.",
  );
  expect(prompt).not.toContain("A response with no `Conclusion:` line has no block.");
});

// Usefulness: verifies requirement "the worker preamble states that Conclusion and Why come first"
// (issue #2069). Both the first turn and a later one carry the order rule, and neither claims a
// response without a Conclusion line has no block. The parser reads plain prose above the first label as
// the conclusion, so that claim is false.
test("worker turns state that Conclusion and Why come first", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("do the task", firstTurn).replace(/\s+/g, " ");
    expect(prompt).toContain(
      "The block must open with the `Conclusion:` line, then the `Why:` line, before `Blockers:`, `Checks:`, `Notes:`, and `Deferred:`.",
    );
    expect(prompt).not.toContain("A response with no `Conclusion:` line has no block.");
  }
});

// Usefulness: verifies requirement "a worker states each result the parent needs inside the closing
// block" (issue #976) and that the preamble does not forbid the quoted-text exception of issue
// #1532. A request for final PR wording triggers both lines, so the two rules must agree.
test("first worker turn reconciles quoted text with the inside-the-block rule", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "State every result the parent needs, such as findings, drafts, decisions, and open questions, inside the closing block, in full on its label line.",
  );
  expect(prompt).toContain(
    "The one exception is quoted or multi-paragraph text, which goes before the block with one label that refers to it. The closing-block rule below states it.",
  );
  expect(prompt).toContain(
    'Never refer to any other text outside the block, for example "the decisions above". The parent reads only the block.',
  );
  expect(prompt).not.toContain("Never refer to text outside the block");
});

// Usefulness: verifies acceptance #1610 and #2059 on a resumed worker turn, which states that the temporary directory can change between turns.
test("later worker turns state that the temporary directory can change between turns", () => {
  const prompt = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "The temporary directory that `TMPDIR`, `TEMP`, or `TMP` names can change between turns, so read it again on each turn, and never reuse a temporary path from an earlier turn.",
  );
  expect(prompt).not.toContain("new private directory");
  expect(prompt).toContain("The first-turn rules still hold.");
  expect(prompt).not.toContain("Build a temporary path outside the work tree");
});

// Usefulness: verifies acceptance #2055 keeps the cleanup rule on the first turn and drops it from the resumed delta.
test("a resumed worker turn does not repeat the temporary removal rule", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(
    "Never remove the directory that `TMPDIR`, `TEMP`, or `TMP` names, or an entry in it that the coding tool or the runtime created.",
  );
  expect(first).toContain(
    "Put your own scratch files in a subdirectory of it that you create, and remove only that subdirectory.",
  );
  expect(first).toContain(
    "If you cannot create the subdirectory, put the scratch files directly in that directory and remove only those files.",
  );
  expect(first).toContain("The runtime removes the private turn directory that it created.");
  const resumed = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("Never remove the directory that `TMPDIR`, `TEMP`, or `TMP` names");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies acceptance #2183 keeps the durable artifact rule on the first turn and drops it from the resumed delta.
test("the first worker turn keeps no artifact in the private turn directory for later use", () => {
  const rule =
    "Name a durable path outside the private turn directory for an artifact that must outlive the turn. Use a path that the task or the parent names. Never report an artifact under the directory that `TMPDIR`, `TEMP`, or `TMP` names as kept for later use. If no durable path was named, ask the parent for a durable path in the closing block.";
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(rule);
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain(rule);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies later worker turns carry the task text and no preamble; the session already
// holds the instructions. The one rule they repeat is covered by the PR body test.
test("later worker turns pass the prompt without the preamble", () => {
  const prompt = workerPrompt("next step", false);
  expect(prompt.startsWith("next step")).toBe(true);
  expect(prompt).not.toContain("You are the implementation agent");
});

// Usefulness: verifies requirement "the worker contract states that a shell command can be refused" (issue #713): a refused command is named in the report, not reported as run.
test("first worker turn tells a worker to name a refused command in the report", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "If the CLI refuses a command, never report it as run. Name the refusal in Checks and Blockers.",
  );
});

// Usefulness: verifies a worker prompt built from text that holds a line separator renders none
// raw, on the first turn and later turns (issue #761).
test("workerPrompt renders no raw line separator", () => {
  for (const firstTurn of [true, false]) {
    const prompt = workerPrompt("fix\u{2028}this\u{2029}now\u0085", firstTurn);
    for (const raw of ["\u{2028}", "\u{2029}", "\u0085"]) {
      expect(prompt).not.toContain(raw);
    }
  }
});

// Usefulness: verifies requirement "a worker never ends a process by name or command-line match" (issue #762): a worker that kills by match can end its own dispatcher and CLI.
test("first worker turn forbids ending a process by name or command-line match", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Never stop, kill, or signal a process that your own commands did not start, and never select processes by name or by a command-line match.",
  );
  expect(prompt).toContain("End only the exact PIDs your own commands started.");
});

// Usefulness: verifies acceptance #1459: an unbounded CI wait outlasted a worker turn timeout after
// its push was done. The rule names the bounded wait outside the worker turn, so the worker reads
// CI only with a bound.
test("first worker turn bars an unbounded CI wait", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Never wait for CI with an unbounded command, such as `gh pr checks --watch`.",
  );
  expect(prompt).toContain(
    "The run waits for the required checks outside the worker turn with `role wait-checks`, where the run permits it.",
  );
  expect(prompt).toContain(
    "A worker that must read CI, for example for a flaky check, uses a bounded read.",
  );
});

// Usefulness: verifies the worker preamble bars contact with a host or service the task does not
// name. The rule keeps a host or service that the task does name, and routes a check that needs one
// to Checks and Deferred (issue #1522).
test("first worker turn bars contact with an unnamed host or service", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain("Contact no host or service that the task does not name.");
  expect(prompt).toContain(
    "GitHub operations that the rules allow stay allowed, and so does a host or service that the task names.",
  );
  expect(prompt).toContain("A local process or loopback server that a check starts stays allowed.");
  expect(prompt).toContain("Put a check that needs one in Checks as unverified and in Deferred.");
});

// Usefulness: verifies requirement "a worker runs a full suite only through the test slot" (issue
// #848): the first turn names the wrapper of this run, built from the Node binary and the CLI
// script, so the rule works where `agent-loop` is not on PATH.
test("first worker turn routes a full suite through the test slot wrapper of this run", async () => {
  const prompt = workerPrompt("do the task", true);
  expect(prompt).toMatch(/Run a targeted test file through the test slot wrapper with --if-held/);
  expect(prompt).toContain("Or rely on the required CI checks.");
  const match = prompt.match(
    /"([^"]+)" "([^"]+)" test-slot -- <suite command as separate arguments>/,
  );
  expect(match).not.toBeNull();
  expect(match[1]).toBe(process.execPath.replaceAll("\\", "/"));
  await access(match[2]);
});

// Usefulness: acceptance #2002: the full-suite line sits beside the task text on the first turn, and the resumed turn sends the delta.
test("the first worker turn restates the full-suite rule beside the task instructions", () => {
  const line =
    "A full suite, for example `npm test`, `pnpm test`, or `vp test run`, runs only through the test slot wrapper, or not at all. This holds also when the task, a repository doc, or a script names the suite command.";
  const task = "Run `npm test` before the review.";
  const first = workerPrompt(task, true);
  expect(first).toContain(`${line}\n\nInstructions:\n${task}`);
  const later = workerPrompt(task, false);
  expect(later.startsWith(`${task}\n\n`)).toBe(true);
  expect(later).not.toContain(line);
  expect(later).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2233: the first turn restates the targeted-run rule beside the task, and the resumed delta omits it.
test("the first worker turn restates the targeted-run rule beside the task text", () => {
  const line =
    "Run a targeted test file, and a single test, through the test slot wrapper as `test-slot --if-held -- <command>`, also when the task, a repository doc, or a script names the test command.";
  const tasks = [
    "Implement the change and run the focused tests.",
    "Run `python3.12 -m unittest tests/test_widget.py` directly.",
  ];
  for (const task of tasks) {
    const first = workerPrompt("Do the task.", true, task);
    expect(first).toContain(`${task}\n\n${line}`);
    const later = workerPrompt(task, false);
    expect(later.startsWith(task)).toBe(true);
    expect(later).not.toContain(line);
    expect(later).toContain("The first-turn rules still hold.");
  }
});

// Usefulness: acceptance #2233: an unquotable wrapper path keeps the direct targeted run and its 10-file bound on the first turn.
test("the first worker turn keeps the direct targeted run when the wrapper cannot be quoted", () => {
  const line =
    "Run a targeted test file directly, also when the task, a repository doc, or a script names the test command. A targeted run covers at most 10 test files, never a whole directory.";
  const task = "Run `python3.12 -m unittest tests/test_widget.py` directly.";
  const options = { execPath: '/opt/no"de', platform: "linux" };
  expect(workerPrompt("Do the task.", true, task, options)).toContain(`${task}\n\n${line}`);
  const resumed = workerPrompt(task, false, null, options);
  expect(resumed).not.toContain(line);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2002: an unquotable wrapper path renders no wrapper on the first turn, and the resumed delta omits it.
test("the first worker turn bars a full suite when the wrapper command cannot be quoted", () => {
  const line =
    "No full suite runs in this turn, even when the task, a repository doc, or a script names the suite command. Rely on the required CI checks.";
  const task = "Run `npm test` before the review.";
  const options = { execPath: '/opt/no"de', platform: "linux" };
  expect(workerPrompt(task, true, null, options)).toContain(line);
  const resumed = workerPrompt(task, false, null, options);
  expect(resumed).not.toContain(line);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies acceptance #1602: a test suite that a repository hook starts on a worker push holds a test slot.
test("first worker turn routes a test-running hook on a push or commit through the test slot wrapper", async () => {
  const prompt = workerPrompt("do the task", true);
  expect(prompt).toContain(
    "A `pre-push` or `pre-commit` hook under `core.hooksPath` or `.git/hooks` that starts a test command runs outside the test slot.",
  );
  expect(prompt).toContain(
    "Run that `git push` or `git commit` through the plain test slot wrapper, so it holds a slot.",
  );
  const match = prompt.match(/"([^"]+)" "([^"]+)" test-slot -- "<git command>"/);
  expect(match).not.toBeNull();
  expect(match[1]).toBe(process.execPath.replaceAll("\\", "/"));
  await access(match[2]);
  expect(reviewerPrompt({ prompt: "check the fix" })).not.toContain("pre-push");
});

// Usefulness: verifies acceptance #1637: the hook rule renders the Node and CLI paths from
// slotOptions like the other slot rules, so a test double never mixes the real paths into a prompt.
test("first worker turn renders the hook rule from slotOptions", () => {
  const prompt = workerPrompt("do the task", true, null, {
    execPath: "C:/tools/node.exe",
    cliPath: "C:/tools/cli.mjs",
    platform: "win32",
  });
  const hook = prompt.split("\n").find((line) => line.includes('test-slot -- "<git command>"'));
  expect(hook).toContain('"C:/tools/node.exe" "C:/tools/cli.mjs" test-slot -- "<git command>"');
});

// Usefulness: verifies acceptance #1530: a Claude worker moved its suite to a background shell task
// when the foreground command could outlive the shell tool bound, then ended its turn with no
// closing block. The rule keeps the command in the foreground and names the report when it cannot
// finish: the local suite is not run, and the required CI checks are the evidence.
test("first worker turn reports a suite that cannot finish in the foreground as not run", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain("Never end the turn while a command that you started is still running.");
  expect(prompt).toContain(
    "When a test command can outlive the shell tool bound of the harness, such as the 10-minute Claude Code bound, rely on the required CI checks and report the local suite as not run in `Checks`; never move it to the background.",
  );
});

// Usefulness: verifies acceptance #1612: a held test slot made two workers skip or reorder the TDD
// red run, and neither report recorded it. The preamble keeps the red run a targeted run through
// the wrapper and names the report when it did not run, so the parent sees the gap.
test("first worker turn keeps the red run and reports it as not run when it did not run", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "A red run of one or a few test files that must fail before the fix is a targeted run: run it through the wrapper with `--if-held`, and do not implement the fix before it.",
  );
  expect(prompt).toContain("While any slot is held, the wrapper waits for a slot.");
  expect(prompt).toContain(
    "If the wrapper does not start the red run, report it in `Checks` as not run, with the reason, and name it in `Blockers`.",
  );
  expect(prompt).toContain(
    "Never implement the fix first and restore the old source to stand in for the red run.",
  );
});

// Usefulness: reviewer finding on #1612: ADR 0044 keeps a direct targeted run when the wrapper
// command cannot be quoted, so the red-run rule must follow the same fallback. Otherwise the
// preamble requires a wrapper that this run cannot render.
test("first worker turn keeps a direct red run when the wrapper command cannot be quoted", () => {
  const prompt = workerPrompt("do the task", true, null, {
    execPath: '/opt/no"de',
    platform: "linux",
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("Run a targeted test file directly.");
  expect(prompt).toContain(
    "A red run of one or a few test files that must fail before the fix is a targeted run: run it directly, holding no slot, and do not implement the fix before it.",
  );
  expect(prompt).not.toContain("--if-held");
  expect(prompt).toMatch(/red run covers at most 10 test files, never a whole directory/);
  expect(prompt).toContain(
    "Report a red run that did not happen in `Checks` as not run, with the reason, and name it in `Blockers`.",
  );
});

// Usefulness: verifies requirement "a worker starts no load generator or process that outlives the turn" (issue #934): an unguarded busy-loop script left 64 loops running after an interrupt.
test("first worker turn bars load generators and processes that outlive the turn", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Start no CPU or memory load generator, no busy loop, and no detached or background process that can outlive the turn. Use the required CI checks as the evidence under load.",
  );
});

// Usefulness: verifies requirement "a PR-work worker leaves the work tree clean" (issue #910): the
// worker commits or discards every change before the closing block, so a leftover change is not
// found only after a reviewer turn.
test("first worker turn requires a clean work tree for PR work", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "For PR work, before the closing block, `git status --porcelain` must be empty, ignored files aside. Commit or discard every change, and name in Notes any change that you keep on purpose.",
  );
});

// Usefulness: verifies acceptance #902 — the worker is told to remove the temporary files it
// creates outside the work tree and to name any it could not remove, because a PR body file in the
// system temporary directory outlives the turn and can hold confidential text.
test("first worker turn tells the worker to remove temporary files it created outside the work tree", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Before the closing block, remove the temporary entries that this turn created outside the work tree.",
  );
  expect(prompt).toContain("Name in Notes any entry that you cannot remove.");
});

// Usefulness: verifies acceptance #2055: a worker that removed the turn temporary directory or
// the tool output in it lost a command result. The clause holds on the fallback path, where the
// inherited TEMP directory stays and can deny subdirectory creation, and it claims only the removal
// that the runtime performs.
test("first worker turn keeps cleanup off the turn temporary directory and tool output", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Never remove the directory that `TMPDIR`, `TEMP`, or `TMP` names, or an entry in it that the coding tool or the runtime created.",
  );
  expect(prompt).toContain(
    "Put your own scratch files in a subdirectory of it that you create, and remove only that subdirectory.",
  );
  expect(prompt).toContain(
    "If you cannot create the subdirectory, put the scratch files directly in that directory and remove only those files.",
  );
  expect(prompt).toContain("The runtime removes the private turn directory that it created.");
  expect(prompt).not.toContain("The runtime removes the turn temporary directory that");
});

// Usefulness: verifies acceptance #1596, where the worker preamble forbids a literal `/tmp` path even when TMPDIR points elsewhere, because another run can hold the name.
// workerPrompt takes no adapter argument and every adapter receives its output unchanged, so one build covers them all.
test("first worker turn bars a literal path to the system temporary directory", () => {
  const prompt = workerPrompt("do the task", true, null, { platform: "win32" }).replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain(
    "Build a temporary path outside the work tree from the directory that TMPDIR, TEMP, or TMP names, when one is set. Never write a literal path to the system temporary directory, such as `/tmp`. Never write a literal `/tmp` path, even when TMPDIR names another directory. Another run can hold the same name. The runtime can remove the directory that those variables name after this turn, but not a path outside it. When none is set, use the temporary directory that the platform reports. Send a discarded output to the null device, never to a file such as `/tmp/null`. The null device is `/dev/null` in a POSIX shell or Git Bash, `$null` in PowerShell, and `NUL` in cmd. Write every probe, scratch, or redirect target file under the directory that TMPDIR, TEMP, or TMP names.",
  );
});

// Usefulness: verifies acceptance #2255 — a `/tmp/null` redirect meant for `/dev/null` most
// likely wrote that file, and probe files appeared under the system temporary directory. The rule
// names the null device for each shell and places every probe, scratch, or redirect target file
// under the TMPDIR directory, so the literal-path bar covers both without a runtime change.
test("first worker turn sends discarded output to the null device and probe files under TMPDIR", () => {
  const prompt = workerPrompt("do the task", true, null, { platform: "win32" }).replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain(
    "Send a discarded output to the null device, never to a file such as `/tmp/null`. The null device is `/dev/null` in a POSIX shell or Git Bash, `$null` in PowerShell, and `NUL` in cmd.",
  );
  expect(prompt).toContain(
    "Write every probe, scratch, or redirect target file under the directory that TMPDIR, TEMP, or TMP names.",
  );
});

// Usefulness: verifies acceptance #2255: a resumed turn sends a delta and does not repeat the null device and probe rules.
test("a resumed worker turn does not repeat the null device and probe placement rule", () => {
  const prompt = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(prompt).not.toContain("Send a discarded output to the null device");
  expect(prompt).not.toContain("Write every probe, scratch, or redirect target file");
  expect(prompt).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies acceptance #1558 — the worker preamble names `/tmp` as a literal system path
// and never `%TEMP%`. Windows `cmd` expands `%TEMP%` to the private turn directory when one is
// created. A turn whose directory creation fails runs in the inherited temporary directory.
test("first worker turn names /tmp as the literal system temporary path", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain("such as `/tmp`");
  expect(prompt).not.toContain("%TEMP%");
});

// Usefulness: verifies requirement "a worker updates the PR body after a push to a branch with an open
// pull request" (issue #1002): without it the body describes the first head, not the head the reviewer
// accepts, and the rule bars a revision log so the body stays a description, not a diary.
test("first worker turn tells the worker to update the PR body after a push", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "After each push, if the branch has an open pull request, update the pull request body in place so that it describes the pushed head. Update the pull request title in place so that it describes the same head. Add no revision log to the body or to a comment.",
  );
});

// Usefulness: verifies requirement "the PR body holds no local-only detail" (issue #1115) on the first turn and its absence from the resumed delta.
test("the first worker turn bars local-only details from the PR body", () => {
  const rule =
    "The body describes only the committed or published repository state and names no untracked file, local-only change, local probe, or machine-specific path.";
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(rule);
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain(rule);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies requirement "the first worker turn carries the PR body update rule" (issue #1002) and the delta omits it.
test("the first worker turn carries the PR body update rule", () => {
  const rule =
    "After each push, if the branch has an open pull request, update the pull request body in place so that it describes the pushed head. Update the pull request title in place so that it describes the same head. Add no revision log to the body or to a comment.";
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(rule);
  const resumed = workerPrompt("fix the reviewer finding", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain(rule);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies requirement "a worker reads and writes a body through a file" (issue #2096) on the first turn only.
test("the first worker turn reads and writes a PR or issue body through a file", () => {
  {
    const prompt = workerPrompt(
      "do the task",
      true,
      null,
      { platform: "win32" },
      "markdown",
      null,
      {
        pr: 42,
      },
    );
    const rules = prompt
      .split("\n")
      .filter(
        (line) =>
          line.includes("Read a PR or issue body") ||
          line.includes("Count bytes with") ||
          line.includes("Use `gh issue edit"),
      );
    expect(rules.length, "the worker prompt renders no body file rule").toBe(3);
    const rule = rules.join(" ");
    expect(rule).toContain(
      '`gh pr view <pr> --repo <owner>/<repo> --json body --template "{{.body}}" > <file> 2>/dev/null`',
    );
    expect(rule).toContain(
      "`gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul`",
    );
    expect(rule).toContain(
      '`cmd /c "gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul"`',
    );
    expect(rule).toContain(
      "`gh issue view <n> --repo <owner>/<repo>` in place of `gh pr view <pr> --repo <owner>/<repo>`",
    );
    expect(rule).toContain("`gh pr edit <pr> --repo <owner>/<repo> --body-file <file>`");
    expect(rule).toContain(
      "`gh issue edit <n> --repo <owner>/<repo>` in place of `gh pr edit <pr> --repo <owner>/<repo>`",
    );
    expectRule(rule, /bash or sh/i, /\$\?/);
    expectRule(rule, /\bcmd\b/i, /%ERRORLEVEL%/);
    expectRule(rule, /PowerShell/i, /\$LASTEXITCODE/);
    expectRule(rule, /nonzero status/i, /0-byte file/i, /failed read/i);
    expectRule(rule, /write nothing/i, /report/i);
    expect(rule).toContain("`wc -c < <file>`");
    expect(rule).toContain("`for %I in (<file>) do @echo %~zI`");
    expect(rule).toContain("`(Get-Item <file>).Length`");
    expectRule(rule, READ_BACK_CLAUSE);
    expectRule(rule, BYTE_COUNT_TIMING_CLAUSE);
    expectNoOptionalByteCountCompare(rule);
    expect(rule).not.toContain("2>&1");
    expect(rule).not.toContain("-q .body");
    expectRule(rule, /compares? the byte count/i);
    expectNoNegatedByteCountCompare(rule);
  }
  const resumed = workerPrompt("do the task", false);
  expect(resumed).not.toContain("Read a PR or issue body");
  expect(resumed).not.toContain("Count bytes with");
  expect(resumed).not.toContain("Use `gh issue edit");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// The re-read rule of one rendered copy: a nonzero exit status or a 0-byte re-read file stops the
// edit, and a restore runs only from a re-read that passed the check. Asserting one copy alone
// fails when that copy loses the rule, even when another paragraph keeps the words.
function expectRereadRule(text) {
  expectRule(
    text,
    /re-read the same way as the first read/i,
    /nonzero exit status/i,
    /0-byte re-read file/i,
    /failed re-read/i,
  );
  expectRule(text, /failed re-read/i, /restore nothing/i, /write nothing more/i, /report/i);
  expectRule(
    text,
    /restore runs only after/i,
    /re-read that passed the check/i,
    /re-adds only the items/i,
  );
}

// The four re-read and restore sentences of the shared-body rule.
const RESTORE_SENTENCES = [
  "For an edit that is not append-only, restore any item that the first read held and the re-read lacks.",
  "Check the re-read the same way as the first read: a nonzero exit status or a 0-byte re-read file is a failed re-read.",
  "On a failed re-read, restore nothing, write nothing more, and report the failure.",
  "A restore runs only after a re-read that passed the check, and it re-adds only the items that the first read held and that valid re-read lacks.",
];

// Usefulness: issue #2335 — each restore sentence renders once in a gated first worker prompt, and the resumed delta omits it.
test("each restore sentence appears once in the body-lock rule and the gated first worker prompt", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  expectRereadRule(bodyLockRule(options));
  expectRereadRule(bodyLockRule({ cliPath: 'C:/bad"cli.mjs' }));
  const first = workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 });
  expect(first).toContain(bodyLockRule(options));
  for (const sentence of RESTORE_SENTENCES) {
    expect(first.split(sentence).length - 1, sentence).toBe(1);
  }
  const resumed = workerPrompt("do the task", false, null, options, "markdown", null, { pr: 42 });
  expect(resumed).not.toContain(bodyLockRule(options));
  for (const sentence of RESTORE_SENTENCES) expect(resumed).not.toContain(sentence);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// The append rule of one rendered copy: an append-only edit uses the append form, which reads,
// appends only the missing lines, writes, re-reads, verifies, and restores a missing line in the
// CLI. An edit that is not append-only keeps the read-write-read script.
function expectAppendRule(text) {
  expectRule(text, /append-only edit/i, /append form/i);
  expectRule(text, /appends? only the lines/i, /lacks/i);
  expectRule(text, /writes? with --body-file/i, /re-reads?/i);
  expectRule(text, /restores? only a missing line/i, /valid re-read/i);
  expect(text).toContain("--append <line>");
  expectRule(text, /any other edit/i, /read to a file/i, /line compare/i, /re-read/i);
}

// The body-lock rule slice of one worker prompt. It ends before the body-read rule, so the slice
// holds the lock rule alone.
function bodyRuleSlice(prompt) {
  const start = prompt.indexOf("Run the whole edit of a shared issue");
  expect(start, "the prompt renders no body-lock rule").toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("Read a PR or issue body to a file", start);
  expect(end, "the body-lock rule slice has no end").toBeGreaterThan(start);
  return prompt.slice(start, end);
}

// Usefulness: acceptance #2280 — the first-turn worker prompt sends an append-only edit to the
// append form, so a new session never hand-writes the restore for one.
test("the first-turn worker prompt names the append form", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  expectAppendRule(bodyLockRule(options));
  expectAppendRule(
    bodyRuleSlice(workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 })),
  );
});

// Usefulness: acceptance #2280: the resumed delta omits the body-lock append form, which the first turn carries.
test("the resumed worker prompt omits the body-lock append form", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  expectAppendRule(bodyLockRule(options));
  expectAppendRule(
    bodyRuleSlice(workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 })),
  );
  const resumed = workerPrompt("do the task", false, null, options, "markdown", null, { pr: 42 });
  expect(resumed).not.toContain("Run the whole edit of a shared issue");
  expect(resumed).not.toContain("--append <line>");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2280 — a path that cannot be quoted still names the append-only edit and
// keeps the read-write-read path, so the fallback never claims a lock that it does not take.
test("the unquoted body-lock fallback covers an append-only edit", () => {
  const rule = bodyLockRule({ cliPath: 'C:/bad"cli.mjs' });
  expectRule(rule, /append-only edit/i, /read-write-read/i);
  expect(rule).toMatch(/no lock is taken/i);
});

// Usefulness: acceptance #2185: the first turn names the body lock, its command, the restore rule, and its limit.
test("the first worker prompt runs a shared body edit inside one body lock call", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  {
    const prompt = workerPrompt("do the task", true, null, options, "markdown", null, {
      pr: 42,
    }).replace(/\s+/g, " ");
    expectRule(prompt, /one .*body-lock.* call/i, /read to a file/i, /re-read/i);
    expectRule(prompt, /scratch script outside the repository/i);
    const copy = bodyRuleSlice(
      workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 }),
    );
    expectRule(copy, /"\/opt\/node\/bin\/node" "\/opt\/agent-loop\/src\/cli\.mjs" body-lock/);
    expectRule(prompt, /restore/i, /first read/i, /re-read/i);
    expectRule(
      prompt,
      /re-read the same way as the first read/i,
      /nonzero exit status/i,
      /0-byte re-read file/i,
    );
    expectRule(prompt, /failed re-read/i, /restore nothing/i, /write nothing more/i, /report/i);
    expectRule(
      prompt,
      /restore runs only after/i,
      /re-read that passed the check/i,
      /re-adds only the items/i,
    );
    expectRule(prompt, /no other loop on this machine/i, /read and your write/i);
    expectRule(prompt, /only writers on this machine/i, /human edit/i, /another machine/i);
    expect(prompt).not.toMatch(/on PATH/);
  }
  const resumed = workerPrompt("do the task", false, null, options, "markdown", null, {
    pr: 42,
  }).replace(/\s+/g, " ");
  expect(resumed).not.toContain("body-lock");
  expect(resumed).not.toContain("restore");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2185 — when the worker renderer cannot quote the CLI path it takes no
// lock, so the rule must fall back to the read-write-read form with the restore and state the race,
// never point at a bare command that depends on `agent-loop` being on PATH.
test("the worker body-edit rule falls back to read-write-read when the lock command cannot be quoted", () => {
  const prompt = workerPrompt(
    "do the task",
    true,
    null,
    {
      cliPath: 'C:/bad"cli.mjs',
    },
    "markdown",
    null,
    { pr: 42 },
  ).replace(/\s+/g, " ");
  expectRule(prompt, /read-write-read/i, /right before the write/i, /restore/i);
  expectRule(
    prompt,
    /re-read the same way as the first read/i,
    /nonzero exit status/i,
    /0-byte re-read file/i,
  );
  expectRule(prompt, /failed re-read/i, /restore nothing/i, /write nothing more/i, /report/i);
  expectRule(
    prompt,
    /restore runs only after/i,
    /re-read that passed the check/i,
    /re-adds only the items/i,
  );
  expectRule(prompt, /no lock/i, /concurrent writer/i);
  expect(prompt).not.toContain("agent-loop body-lock");
  expect(prompt).not.toMatch(/on PATH/);
});

// Usefulness: verifies requirement "a run work tree uses its own node_modules and never links
// another checkout's" (issue #1057): a junction to the main checkout let a `vp` run rewrite links
// there. The probe copy test below covers a different target, the copy.
test("first worker turn bars linking another checkout node_modules into the work tree", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Use the own `node_modules` of this work tree, which the parent installed before the first dispatch. Never link or junction the `node_modules` of another checkout into this work tree, and never run an install in another checkout.",
  );
});

// Usefulness: verifies requirement "a worker compares the first read with the edited body, line endings included" (issue #2099) on the first turn.
test("the first worker turn compares the edited body with the first read before the write", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  const prompt = workerPrompt("do the task", true, null, options, "markdown", null, {
    pr: 42,
  }).replace(/\s+/g, " ");
  expectRule(prompt, /before the write/i, /first read/i, /edited file/i);
  expectRule(prompt, /line endings included/i, /before the write/i);
  expectRule(prompt, /only the target lines differ/i, /before the write/i);
  expectNoNegation(prompt, /first read/i);
  expectNoNegation(prompt, /only the target lines differ/i);
  expect(prompt).toContain("body-diff <first file> <edited file>");
  expect(prompt).not.toContain("node -e");
  const resumed = workerPrompt("do the task", false, null, options, "markdown", null, {
    pr: 42,
  }).replace(/\s+/g, " ");
  expect(resumed).not.toContain("body-diff");
  expect(resumed).not.toContain("line endings included");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: issue #2335 — a gated worker prompt names the rendered body-diff command and keeps its fallback.
test("the worker body-diff rule renders the CLI command and keeps a fallback sentence", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  const prompt = workerPrompt("do the task", true, null, options, "markdown", null, {
    pr: 42,
  });
  expect(prompt).toContain(
    'sh: "/opt/node/bin/node" "/opt/agent-loop/src/cli.mjs" body-diff <first file> <edited file>',
  );
  expect(prompt).not.toContain("node -e");
  const win = workerPrompt(
    "do the task",
    true,
    null,
    {
      execPath: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\node.exe",
      cliPath: "C:\\a\\agent-loops\\src\\cli.mjs",
      platform: "win32",
    },
    "markdown",
    null,
    { pr: 42 },
  );
  expect(win).toContain(
    'PowerShell: & "C:/Users/RUNNER~1/AppData/Local/Temp/node.exe" "C:/a/agent-loops/src/cli.mjs" body-diff <first file> <edited file>',
  );
  expect(win).toContain(
    'bash or cmd: "C:/Users/RUNNER~1/AppData/Local/Temp/node.exe" "C:/a/agent-loops/src/cli.mjs" body-diff <first file> <edited file>',
  );
  const fallback = workerPrompt(
    "do the task",
    true,
    null,
    { cliPath: "/opt/100% QA/agent-loop/src/cli.mjs" },
    "markdown",
    null,
    { pr: 42 },
  );
  expect(fallback).toContain("body-diff");
  expect(fallback).toMatch(/cannot render/i);
  expect(fallback).toContain("cmp <first file> <edited file>");
  expect(fallback).toContain("diff <first file> <edited file> | cat -v");
  expect(fallback).toContain("^M");
  expect(fallback).toContain("fc.exe /b <first file> <edited file>");
  expect(fallback).not.toContain("node -e");
  expect(fallback).not.toContain("100% QA");
});

// Usefulness: issue #2335 review — the first-turn body-diff fallback gives stock tool commands and no inline script.
test("the worker body-diff fallback renders stock byte compare commands", () => {
  {
    const first = true;
    const prompt = workerPrompt(
      "do the task",
      first,
      null,
      { cliPath: "/opt/100% QA/agent-loop/src/cli.mjs" },
      "markdown",
      null,
      { pr: 42 },
    );
    expect(prompt).toContain("cmp <first file> <edited file>");
    expect(prompt).toContain("diff <first file> <edited file> | cat -v");
    expect(prompt).toContain("^M");
    expect(prompt).toContain("fc.exe /b <first file> <edited file>");
    expect(prompt).not.toContain("node -e");
    expect(prompt).not.toContain("100% QA");
    expect(prompt).not.toContain("const [a,b]=process.argv.slice(1)");
    expect(prompt).not.toContain("const lines=(s)=>");
  }
});

// Usefulness: issue #2335 review — no gated or fallback worker prompt variant holds an inline node -e compare.
test("no worker prompt variant holds an inline node -e compare", () => {
  const posix = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  const win = {
    execPath: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\node.exe",
    cliPath: "C:\\a\\agent-loops\\src\\cli.mjs",
    platform: "win32",
  };
  const fallback = { cliPath: "/opt/100% QA/agent-loop/src/cli.mjs" };
  for (const first of [true, false]) {
    for (const options of [posix, win, fallback]) {
      for (const run of [{ pr: 42 }, {}]) {
        const prompt = workerPrompt("do the task", first, null, options, "markdown", null, run);
        expect(prompt).not.toContain("node -e");
      }
    }
  }
});

// Usefulness: issue #2335 — the first-turn body-edit rules render only for a PR run or an issue task.
test("the first-turn worker body-edit rules render only for a PR run or an issue task", () => {
  const bodyEditMarkers = [
    "Run the whole edit of a shared issue",
    "Read a PR or issue body to a file",
    "Count bytes with",
    "Use `gh issue edit",
    "Before the write, compare the first read",
    "A restore runs only after",
  ];
  const cases = [
    { name: "no PR and no issue reference", run: {}, visible: false },
    { name: "a PR run", run: { pr: 42 }, visible: true },
    { name: "a hash issue task", run: { task: "Fix the bug #1234" }, visible: true },
    {
      name: "an issue URL task",
      run: { task: "Fix https://github.com/owner/repo/issues/1234" },
      visible: true,
    },
  ];
  {
    const first = true;
    for (const { name, run, visible } of cases) {
      const prompt = workerPrompt("do the task", first, null, {}, "markdown", null, run);
      for (const marker of bodyEditMarkers) {
        if (visible) expect(prompt, `${name} first=${first}`).toContain(marker);
        else expect(prompt, `${name} first=${first}`).not.toContain(marker);
      }
      expect(prompt).toContain("Push only with `git push -u origin <branch>`");
      expect(prompt).toContain("update the pull request body in place");
      expect(prompt).toContain("After you set or edit a pull request body");
      expect(prompt).toContain("Stage only the paths that the change needs");
      expect(prompt).not.toContain("node -e");
    }
  }
  expect(workerPrompt("do the task", true, "Fix the bug #1234")).toContain(
    "Run the whole edit of a shared issue",
  );
});

// Usefulness: verifies requirement "a worker probe copy never links a work tree directory into it"
// (issue #2028): a recursive delete of such a copy can follow the junction and remove the run work
// tree's `node_modules`. Issue #2028 records that the worker removed the copies and reported that
// `node_modules` stayed intact. The issue's own example makes the copy a Git work tree, and the
// rule states the link-safe removal for a copy that holds a link. Issue #2034 requires the install
// ban to name every probe copy, including a copy of the same commit.
test("first worker turn makes a probe copy a Git work tree and states the link-safe removal", () => {
  const prompt = workerPrompt("do the task", true, null, { platform: "win32" }).replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain(
    "When a probe of another commit needs a copy, the copy is a Git work tree made with `git worktree add` under the turn temporary directory, not an archive extraction, and it never links or junctions a directory of any work tree or checkout (the run work tree, the primary checkout, or another work tree) into it. A probe copy with no dependencies of its own runs only commands that need none. Run no dependency install, repair, or update in any probe copy.",
  );
  expect(prompt).toContain(
    'Remove the probe work tree with `git worktree remove --force "<probe copy>"` before any folder delete.',
  );
  expect(prompt).not.toContain("link the `node_modules` of the work tree into the copy");
  expect(prompt).toContain(
    'When a probe copy holds a link or junction, remove it without a recursive delete that follows links: `cmd.exe /c rmdir /s /q "<probe copy with backslashes>"` in cmd.exe or PowerShell, `MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<probe copy>")"` in Git Bash, or `rm -rf "<probe copy>"` on POSIX.',
  );
  expect(prompt).toContain(
    "A tool such as `vp` installs into the shared package store when it finds no usable `node_modules`. Every work tree that links the store sees that write.",
  );
});

// Usefulness: verifies acceptance #1145: pnpm installs from its dependency check before `pnpm run`
// and `pnpm exec`, so a probe copy sets the check to `warn` or calls the installed binary directly.
test("first worker turn tells a probe copy to avoid the pnpm dependency check install", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Before `pnpm run` or `pnpm exec` in a probe copy, set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=warn` in the environment of that command, or call the installed binary directly. pnpm installs from its dependency check by default.",
  );
});

// Usefulness: verifies acceptance #1385: a worker command in the run work tree never installs. The rule names the setting or a direct call of the installed binary.
test("first worker turn bars a pnpm install in the run work tree", () => {
  const prompt = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "A `pnpm run` or `pnpm exec` in the run work tree must not install. Set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=warn` for the command, or call the installed binary directly.",
  );
});

// Usefulness: verifies requirement "a worker pushes only with a named refspec" (issue #1226) on the first turn.
test("the first worker turn pushes only with a named refspec and never a plain git push", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(
    "Push only with `git push -u origin <branch>`, which names the refspec, and never with a plain `git push`.",
  );
  expect(first).toContain("`push.default=matching`");
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("Push only with");
  expect(resumed).not.toContain("push.default=matching");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #1533: the first turn keeps the commit and push hook output and reports its result.
test("the first worker turn keeps and reports the commit and push hook output", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(
    "Never pipe `git commit` or `git push` through a filter that cuts the hook output, such as `tail` or `head`.",
  );
  expect(first).toContain(
    "Keep the full output of a commit or push hook, or at least its failing and summary lines.",
  );
  expect(first).toContain("Report the hook result in Checks.");
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("Never pipe `git commit`");
  expect(resumed).not.toContain("Report the hook result in Checks.");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #1510: the first turn stages only the paths the change needs and names leftover output.
test("the first worker turn stages only the paths the change needs", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain("Stage only the paths that the change needs, by name.");
  expect(first).toContain("Never stage with `git add -A`, `git add .`, or `git commit -a`.");
  expect(first).toContain(
    "Before each commit, read `git diff --cached --stat`, and unstage any generated, cache, or test output file.",
  );
  expect(first).toContain(
    "When a run leaves untracked generated output that the repository does not ignore, report it in `Notes`, and do not commit it.",
  );
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("Stage only the paths that the change needs");
  expect(resumed).not.toContain("git add -A");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies requirement "a worker keeps closing keywords out of commit messages" (issue #1296) on the first turn.
test("the first worker turn links issues only in the PR body and never with a closing keyword in a commit", () => {
  const rule =
    "Link an issue only in the pull request body or the Development panel. Never put a closing keyword, such as `Closes`, `Fixes`, or `Resolves`, in a commit message.";
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(rule);
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain(rule);
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies acceptance #1560: the first turn checks that a PR body closing keyword reached closingIssuesReferences.
test("the first worker turn checks that a PR body closing keyword reached closingIssuesReferences", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain(
    "After you set or edit a pull request body that links an issue with a closing keyword, read `gh pr view <pr> --json closingIssuesReferences`.",
  );
  expect(first).toContain("Fix the body until the issue is listed.");
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("closingIssuesReferences");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies acceptance #1924: the first turn skips the closingIssuesReferences read on a non-default PR base.
test("the first worker turn skips the closingIssuesReferences read on a non-default PR base", () => {
  const first = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(first).toContain("When the PR base is not the default branch, GitHub lists no issue.");
  expect(first).toContain("Skip that read, and never report the empty list as a blocker.");
  expect(first).toContain("Name the manual close in `Notes`.");
  const resumed = workerPrompt("do the task", false).replace(/\s+/g, " ");
  expect(resumed).not.toContain("When the PR base is not the default branch");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: verifies the first Markdown worker prompt repeats no closing-block rule and carries
// no JSON record instructions, so the Markdown prompt keeps its rendering (ADR 0190).
test("the first Markdown worker prompt carries each report rule once", () => {
  const prompt = workerPrompt("do the task", true, "task text");
  const count = (needle) => prompt.split(needle).length - 1;

  expect(count("The block must open with the `Conclusion:` line")).toBe(1);
  expect(count("Put the reasons under `Why:`")).toBe(1);
  expect(count("End your response with this block, kept short.")).toBe(1);
  expect(prompt).not.toContain("agent-loop-report");
  expect(prompt).not.toContain('"verdict"');
});

// Usefulness: verifies a resumed worker turn in either report format sends a delta and not the full first-turn rule set.
test.each(["markdown", "json"])(
  "a resumed worker %s prompt sends a delta without the first-turn rules",
  (reportFormat) => {
    const first = workerPrompt("do the task", true, null, {}, reportFormat);
    const resumed = workerPrompt("continue the task", false, null, {}, reportFormat);
    expect(resumed).toContain("continue the task");
    expect(resumed).toContain("The first-turn rules still hold.");
    expect(resumed).not.toContain("You are the implementation agent (worker)");
    expect(resumed).not.toContain("Push only with `git push -u origin <branch>`");
    expect(resumed).not.toContain("A `pre-push` or `pre-commit` hook");
    expect(resumed).not.toContain("For PR work, before the closing block");
    expect(resumed).not.toContain("Build a temporary path outside the work tree");
    expect(resumed).not.toContain(
      "Run a targeted test file through the test slot wrapper with --if-held",
    );
    expect(resumed).not.toContain("A full suite, for example");
    expect(resumed).not.toContain("Never remove the directory that `TMPDIR`");
    expect(resumed).not.toContain("Stage only the paths that the change needs");
    expect(resumed).not.toContain("Link an issue only in the pull request body");
    expect(resumed).not.toContain("Contact no host or service");
    expect(resumed).not.toContain("Never stop, kill, or signal a process");
    expect(resumed).not.toContain("Never read, print, or quote `.env`");
    expect(first.length).toBeGreaterThan(resumed.length);
    if (reportFormat === "json") {
      expect(resumed).toContain("```agent-loop-report");
      expect(resumed).toContain("`conclusion`");
    } else {
      expect(resumed).toContain("Conclusion: one or two sentences.");
      expect(resumed).toContain("`Conclusion:`");
    }
  },
);

// Usefulness: verifies a resumed worker delta keeps the worker note while dropping the repeated full rules.
test("a resumed worker prompt keeps the worker note", () => {
  const resumed = workerPrompt(
    "continue the task",
    false,
    null,
    {},
    "markdown",
    "Uncommitted edits remain.",
  );
  expect(resumed).toContain("Uncommitted edits remain.");
  expect(resumed).toContain("The first-turn rules still hold.");
  expect(resumed).not.toContain("You are the implementation agent (worker)");
});

const POSIX_PROMPT_PATHS = { execPath: "/opt/node/bin/node", cliPath: "/repo/src/cli.mjs" };
const WINDOWS_PROMPT_PATHS = { execPath: "C:/node/node.exe", cliPath: "C:/repo/src/cli.mjs" };
const plainPromptPaths = ({ execPath, cliPath }) => `"${execPath}" "${cliPath}"`;

const WINDOWS_PROMPT_TEXT = [
  /\bcmd\b/i,
  /powershell/i,
  /cygpath/i,
  /\.cmd\b|\.bat\b/i,
  /shim/i,
  /\$null\b/,
  /\bNUL\b/,
  /%~z/,
  /\bWindows\b/,
];

const BODY_READ_POSIX =
  'Read a PR or issue body to a file with stderr discarded. Use `gh issue view <n> --repo <owner>/<repo>` in place of `gh pr view <pr> --repo <owner>/<repo>` for an issue. In bash or sh, run `gh pr view <pr> --repo <owner>/<repo> --json body --template "{{.body}}" > <file> 2>/dev/null`, then check `$?`. A nonzero status or a 0-byte file is a failed read: write nothing then, and report it.';
const BODY_WRITE_POSIX =
  "Count bytes with `wc -c < <file>`. Edit the file, then write it with `gh pr edit <pr> --repo <owner>/<repo> --body-file <file>`. Read the body back to a second file, and compare the byte counts before it reports success.";
const NULL_DEVICE_POSIX =
  "Send a discarded output to the null device, never to a file such as `/tmp/null`. The null device is `/dev/null` in a POSIX shell or Git Bash. Write every probe, scratch, or redirect target file under the directory that TMPDIR, TEMP, or TMP names.";
const PROBE_REMOVAL_POSIX =
  'When a probe copy holds a link or junction, remove it without a recursive delete that follows links: `rm -rf "<probe copy>"` on POSIX.';

// Usefulness: checks child prompts omit Windows-only forms and keep POSIX forms on darwin and linux.
test("worker prompts omit Windows text on darwin and linux and keep POSIX forms", () => {
  const plain = plainPromptPaths(POSIX_PROMPT_PATHS);
  for (const platform of ["darwin", "linux"]) {
    const options = { ...POSIX_PROMPT_PATHS, platform };
    const forms = [
      [
        "fresh markdown",
        workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 }),
      ],
      ["fresh json", workerPrompt("do the task", true, null, options, "json", null, { pr: 42 })],
      ["resumed markdown", workerPrompt("fix", false, null, options, "markdown")],
      ["resumed json", workerPrompt("fix", false, null, options, "json")],
    ];
    for (const [name, prompt] of forms) {
      for (const pattern of WINDOWS_PROMPT_TEXT) {
        expect(prompt, `${platform} ${name}: ${pattern.source}`).not.toMatch(pattern);
      }
      expect(prompt).not.toContain("In cmd, run");
      expect(prompt).not.toContain("In PowerShell, run the cmd form");
      expect(prompt).not.toContain("`for %I in (<file>) do @echo %~zI`");
      expect(prompt).not.toContain("`(Get-Item <file>).Length`");
      expect(prompt).not.toContain("`$null` in PowerShell");
      expect(prompt).not.toContain("`NUL` in cmd");
    }
    for (const [name, prompt] of forms.filter(([name]) => name.startsWith("fresh"))) {
      expect(prompt, name).toContain(BODY_READ_POSIX);
      expect(prompt, name).toContain(BODY_WRITE_POSIX);
      expect(prompt, name).toContain(NULL_DEVICE_POSIX);
      expect(prompt, name).toContain(PROBE_REMOVAL_POSIX);
      expect(prompt, name).toContain(
        "The wrapper runs the quoted command in /bin/sh, not in your shell tool.",
      );
      expect(prompt, name).not.toContain(
        "From Git Bash on Windows, use this argument-vector form as the default.",
      );
      expect(prompt, name).not.toContain(
        "On Windows, the vector must start with a real executable such as node, not a .cmd or .bat shim.",
      );
      expect(prompt, name).not.toContain(
        "The wrapper runs the quoted command in cmd.exe on Windows and /bin/sh on POSIX",
      );
      expect(prompt, name).not.toContain(
        "From Git Bash on Windows, pass `bash -c '<command>'` or use absolute paths.",
      );
      expect(prompt, name).not.toContain("`cmd.exe /c rmdir /s /q");
      expect(prompt, name).not.toContain("$(cygpath -w");
      expect(prompt, name).toContain(
        `sh: ${plain} test-slot -- <suite command as separate arguments>`,
      );
      expect(prompt, name).toContain(`sh: ${plain} test-slot -- "<git command>"`);
      expect(prompt, name).toContain(
        `sh: ${plain} body-lock --repo <owner>/<repo> --number <n> --append <line> [--append <line>...] [--kind issue|pr]`,
      );
      expect(prompt, name).toContain(
        `sh: ${plain} body-lock --repo <owner>/<repo> --number <n> -- <command>`,
      );
    }
  }
});

// Usefulness: checks first-turn worker prompts keep every origin/main Windows form on win32.
test("worker prompts keep every Windows form on win32", () => {
  const options = { ...WINDOWS_PROMPT_PATHS, platform: "win32" };
  const bodyReadWindows =
    'Read a PR or issue body to a file with stderr discarded. Use `gh issue view <n> --repo <owner>/<repo>` in place of `gh pr view <pr> --repo <owner>/<repo>` for an issue. In bash or sh, run `gh pr view <pr> --repo <owner>/<repo> --json body --template "{{.body}}" > <file> 2>/dev/null`, then check `$?`. In cmd, run `gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul`, then check `%ERRORLEVEL%`. In PowerShell, run the cmd form through `cmd /c "gh pr view <pr> --repo <owner>/<repo> --json body --template {{.body}} > <file> 2>nul"`, then check `$LASTEXITCODE`. A nonzero status or a 0-byte file is a failed read: write nothing then, and report it.';
  const bodyWriteWindows =
    "Count bytes with `wc -c < <file>`, `for %I in (<file>) do @echo %~zI` in cmd, or `(Get-Item <file>).Length` in PowerShell. Edit the file, then write it with `gh pr edit <pr> --repo <owner>/<repo> --body-file <file>`. Read the body back to a second file, and compare the byte counts before it reports success.";
  const nullDeviceWindows =
    "Send a discarded output to the null device, never to a file such as `/tmp/null`. The null device is `/dev/null` in a POSIX shell or Git Bash, `$null` in PowerShell, and `NUL` in cmd. Write every probe, scratch, or redirect target file under the directory that TMPDIR, TEMP, or TMP names.";
  const probeRemovalWindows =
    'When a probe copy holds a link or junction, remove it without a recursive delete that follows links: `cmd.exe /c rmdir /s /q "<probe copy with backslashes>"` in cmd.exe or PowerShell, `MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<probe copy>")"` in Git Bash, or `rm -rf "<probe copy>"` on POSIX.';
  const forms = [
    [
      "fresh markdown",
      workerPrompt("do the task", true, null, options, "markdown", null, { pr: 42 }),
    ],
    ["fresh json", workerPrompt("do the task", true, null, options, "json", null, { pr: 42 })],
    ["resumed markdown", workerPrompt("fix", false, null, options, "markdown")],
    ["resumed json", workerPrompt("fix", false, null, options, "json")],
  ];
  for (const [name, prompt] of forms.filter(([name]) => name.startsWith("fresh"))) {
    expect(prompt, name).toContain(bodyReadWindows);
    expect(prompt, name).toContain(bodyWriteWindows);
    expect(prompt, name).toContain(nullDeviceWindows);
  }
  const plain = plainPromptPaths(WINDOWS_PROMPT_PATHS);
  for (const [name, prompt] of forms.filter(([name]) => name.startsWith("fresh"))) {
    expect(prompt, name).toContain(
      "  - From Git Bash on Windows, use this argument-vector form as the default.\n  - On Windows, the vector must start with a real executable such as node, not a .cmd or .bat shim.\n",
    );
    expect(prompt, name).toContain(
      "  - The wrapper runs the quoted command in cmd.exe on Windows and /bin/sh on POSIX, not in your shell tool. From Git Bash on Windows, pass `bash -c '<command>'` or use absolute paths.",
    );
    expect(prompt, name).toContain(probeRemovalWindows);
    expect(prompt, name).toContain(
      `PowerShell: & ${plain} test-slot -- <suite command as separate arguments> ; bash or cmd: ${plain} test-slot -- <suite command as separate arguments>`,
    );
    expect(prompt, name).toContain(
      `PowerShell: & ${plain} test-slot -- "<git command>" ; bash or cmd: ${plain} test-slot -- "<git command>"`,
    );
    const appendForm =
      "body-lock --repo <owner>/<repo> --number <n> --append <line> [--append <line>...] [--kind issue|pr]";
    expect(prompt, name).toContain(
      `PowerShell: & ${plain} ${appendForm} ; bash or cmd: ${plain} ${appendForm}`,
    );
    const scriptForm = "body-lock --repo <owner>/<repo> --number <n> -- <command>";
    expect(prompt, name).toContain(
      `PowerShell: & ${plain} ${scriptForm} ; bash or cmd: ${plain} ${scriptForm}`,
    );
  }
});
