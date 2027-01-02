import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { readUserDocs } from "../fs-helpers.mjs";
import { expect, test } from "vite-plus/test";
import { parseBatchArgs } from "../../src/batch/args.mjs";
import { reviewerPrompt } from "../../src/prompts/reviewer.mjs";
import { initialPrompt, resultPrompt } from "../../src/prompts/orchestrator.mjs";
import { githubCredentialRule } from "../../src/prompts/rules.mjs";
import { parseOutcomeRules, waitOutcomeRules } from "../../src/prompts/wait-outcomes.mjs";
import { withEveryOutcome, withOutcome } from "../wait-outcome-helpers.mjs";
import {
  expectNoNegation,
  expectRule,
  expectReviewerGateRule,
  clauses,
  COMPARE_BEFORE_FINISH,
  PARENT_CREDENTIAL_RULE,
  RESOLVE_PR_HEAD,
  REQUIRE_CLEAN_TRUE,
  ACCEPT_WITHOUT_CHECKS,
  UNRESOLVED_HEAD_CONDITION,
  DO_NOT_FINISH_AS_VERIFIED,
  BOTH_ACTIONS_ON_UNRESOLVED,
  RECORD_UNDER_NOT_DONE_AND_OPEN,
  NAMED_TARGET,
  commitTargets,
  gatedPrompt,
  unqualifiedDenials,
} from "../prompts/orchestrator-helpers.mjs";

const instructionsPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../docs/orchestrator-instructions.md",
);

/** The only work tree command of the instructions: the creation step that sets no upstream (#985). */
const WORK_TREE_CREATE_COMMAND =
  "git worktree add --no-track -b <branch> <work tree> origin/<default>";
/** The creation step for a repository with no remote, where the base is the local default branch (#1099). */
const WORK_TREE_CREATE_NO_REMOTE_COMMAND =
  "git worktree add --no-track -b <branch> <work tree> <default>";
const WORK_TREE_REMOVE_COMMAND = 'git worktree remove --force "<work tree>"';

const referenceSectionsDir = join(dirname(instructionsPath), "orchestrator");
/** The repository root that holds the user docs. */
const docsRoot = resolve(dirname(instructionsPath), "..");

/** The reference section files of the instructions, sorted by name. */
async function referenceSectionNames() {
  return (await readdir(referenceSectionsDir)).filter((name) => name.endsWith(".md")).sort();
}

/** The instructions as one text: the core, then every reference section file. */
async function readInstructions() {
  const names = await referenceSectionNames();
  const parts = [
    readFile(instructionsPath, "utf8"),
    ...names.map((name) => readFile(join(referenceSectionsDir, name), "utf8")),
  ];
  return (await Promise.all(parts)).join("\n\n");
}

/** A reference section file as one whitespace-normalized line. */
async function readSectionText(name) {
  const text = await readFile(join(referenceSectionsDir, name), "utf8");
  return text.replace(/\s+/g, " ");
}

// The headless result prompt with every conditional field present, for parity checks.
function conditionalResultPrompt(reportFormat = "markdown") {
  return resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      localSourceChangedInTurn: ["src/local.txt"],
      sharedGitChanged: ["core.hooksPath"],
      mainWorkTreeChanged: ["file.txt"],
      mainWorkTreeFastForward: { before: "aaa", after: "bbb" },
      mainWorkTreeChangedInTurn: ["file.txt"],
      lockfileChanged: ["pnpm-lock.yaml"],
      inheritedTmpdirEntries: ["m54-3db54ca8"],
      packageStoreEntries: ["v11/projects/hash1"],
      hookOutsideSlot: ["pre-push"],
      reportOutsideBlockLabels: ["Why"],
      reportCopiedTaskLabels: ["Conclusion"],
      testRun: { status: "pass", exitCode: 0, advisory: true },
      refusal: "provider-safety",
    },
    stepsUsed: 1,
    maxSteps: 5,
    reportFormat,
  });
}

// The inherited temporary directory rule renders on the result prompt that carries the field.
const HEADLESS_INHERITED_TMPDIR_PROMPT = resultPrompt({
  result: {
    role: "reviewer",
    status: "ok",
    response: "done",
    inheritedTmpdirEntries: ["m54-3db54ca8"],
  },
  stepsUsed: 1,
  maxSteps: 3,
});

// Asserts no commit or push in the text targets a branch of the rule's own, so a
// target such as `main` or `origin/main` fails.
function expectNoNamedBranchTarget(text) {
  for (const target of commitTargets(text)) {
    expect(NAMED_TARGET.test(target), `the rule commits on ${target}, a branch of its own`).toBe(
      false,
    );
  }
}

// The stop rule of the interactive parent. The headless runtime ends the run itself (ADR 0405).
const INTERACTIVE_PARENT_RULES = [
  (text) => expectRule(text, /mainWorkTreeChanged/, /stop the run/i, /user/i),
];

// The parent rules that the interactive instructions and the headless prompt share. Each entry is
// one check run against both texts. A rule that one text states and the other does not fails the
// parity check. So does a rule that either text states with the negation dropped or the action
// unbound (issue #217, issue #252, #328).
const SHARED_PARENT_RULES = [
  (text) => expectRule(text, /PR work/i, /pull request/i),
  (text) =>
    expectRule(text, /name[^.!?]{0,40}PR branch/i, /worker/i, /commit/i, /push/i, /reviewed head/i),
  // Every commit or push that the parent rule names must target the branch that it just named,
  // never a branch of its own. So `on main` and `origin/main` fail.
  (text) => expectNoNamedBranchTarget(text),
  (text) => expectRule(text, /PR number/i, /head commit/i),
  (text) => expectRule(text, /run supplies the PR number/i, /head commit comes from that PR/i),
  (text) => expectRule(text, COMPARE_BEFORE_FINISH),
  (text) => expectRule(text, RESOLVE_PR_HEAD),
  (text) => expectRule(text, REQUIRE_CLEAN_TRUE),
  (text) => expectRule(text, ACCEPT_WITHOUT_CHECKS),
  (text) => expectRule(text, UNRESOLVED_HEAD_CONDITION),
  (text) => expectRule(text, DO_NOT_FINISH_AS_VERIFIED),
  (text) => expectRule(text, BOTH_ACTIONS_ON_UNRESOLVED),
  (text) => expectRule(text, RECORD_UNDER_NOT_DONE_AND_OPEN),
  // Issue #910: a PR-work worker envelope with `clean: false` gets a worker correction, never a
  // reviewer.
  (text) =>
    expectRule(
      text,
      /workTree/,
      /clean: false/,
      /PR work/i,
      /dispatch (?:a|the) worker/i,
      /not (?:a|the) reviewer/i,
    ),
  // Issue #1448: the field reports a main work tree change by path. It states its read limits, and
  // the parent leaves the change to the user.
  (text) => expectRule(text, /mainWorkTreeChanged/, /linked run/i),
  (text) =>
    expectRule(text, /mainWorkTreeChanged/, /dirty/i, /untracked/i, /committed/i, /content/i),
  (text) => expectRule(text, /mainWorkTreeChanged/, /failed or canceled/i),
  (text) => expectRule(text, /mainWorkTreeChanged/, /deadline/i, /proves nothing/i),
  (text) => expectRule(text, /mainWorkTreeChanged/, /change observed between two reads/i),
  (text) => expectRule(text, /mainWorkTreeChanged/, /leave/i, /user/i),
  // Issue #1556: an edit that the turn restores is reported by path under open, and an absent field
  // from a failed watch proves nothing.
  (text) => expectRule(text, /mainWorkTreeChangedInTurn/, /restores? before it ends/i),
  // Issue #1678: a worker report that its edit landed in another checkout stops the run, and
  // mainWorkTreeChangedInTurn stays report-only because a concurrent run can name the same path.
  (text) =>
    expectRule(
      text,
      /worker report/i,
      /edit landed in another checkout/i,
      /stop the run/i,
      /leave that checkout to the user/i,
    ),
  (text) => expectRule(text, /mainWorkTreeChangedInTurn/, /report-only/i, /one run/i),
  // Issue #1583: a read-only access names no path.
  (text) => expectRule(text, /read-only access/i, /names no path|neither field/i),
  (text) => expectRule(text, /under open/i, /finish summary/i),
  (text) => expectRule(text, /watch, read, or bound failure/i, /no field/i),
  (text) => expectRule(text, /created and removed before an in-window read/i, /unseen/i),
  // Issue #1485: a fast-forward to the remote default branch goes under open with no stop, and
  // every other change keeps the stop rule.
  (text) => expectRule(text, /mainWorkTreeFastForward/, /old and new head/i),
  (text) => expectRule(text, /fast-forward to the remote default branch/i, /open/i, /no stop/i),
  (text) => expectRule(text, /new head/i, /remote-tracking ref/i, /default branch/i),
  (text) =>
    expect(text).toMatch(
      /(?:field requires|field holds when) every dirty, untracked, or unignored entry before the turn (?:to be present after it|is still present after the turn)/,
    ),
  (text) => expectRule(text, /git pull/i, /does not prove/i, /head/i),
  (text) => expectRule(text, /detached head/i, /branch switch/i, /non-fast-forward/i, /field/i),
  // Issue #2292: a fast-forward with identical dirty entries still reports the heads, and an entry
  // that changes or lies on a commit path keeps the path report.
  (text) =>
    expect(text).toMatch(
      /The field requires every dirty, untracked, or unignored entry before the turn to be present after it\. Each such entry must keep the same status, content hash, staged blob, and owner execute mode\. No such entry is a path touched by the fast-forward commit range\.|The field holds when every dirty, untracked, or unignored entry before the turn is still present after the turn\. The fast-forward requires the same status, content hash, staged blob, and owner execute mode for each entry\. No entry is a path touched by the fast-forward commit range\./,
    ),
  (text) =>
    expectRule(
      text,
      /no (?:such )?entry is a path touched/i,
      /path touched by the fast-forward commit range/i,
    ),
  (text) => expectRule(text, /appears, disappears, or changes/i, /mainWorkTreeChanged/),
  (text) =>
    expect(text).toMatch(
      /A dirty or untracked entry that appears, disappears, or changes during the turn keeps the full `mainWorkTreeChanged` report\. An entry that is a path touched by the fast-forward commit range keeps that full report\.|A dirty or untracked entry that appears, disappears, or changes keeps the full mainWorkTreeChanged report\. An entry that is a path touched by the fast-forward commit range keeps mainWorkTreeChanged\./,
    ),
  (text) => expectRule(text, /unavailable hash/i, /accounted-for deletion/i),
  (text) => expectRule(text, /dirty submodule/i, /mainWorkTreeChanged/, /name that path/i),
  (text) => expectRule(text, /range covers every commit/i, /first parent/i),
  (text) => expectRule(text, /range read/i, /endpoint path report/i, /no fast-forward/i),
  (text) =>
    expect(text).toMatch(
      /range includes a change that a later commit reverts\. It includes both sides of a local or commit rename and each merge's change against its first parent\.|range includes a change a later commit reverts, both rename sides, and each merge against its first parent\./,
    ),
  // Issue #984: a change to shared Git state from a linked work tree is reported by item name, and
  // the parent reports it.
  (text) =>
    expect(text).toMatch(
      /sharedGitChanged` only when the turn changed shared Git state outside the work tree\. That state is `core\.hooksPath`, a file in the common `hooks\/` directory, or a remote\.|sharedGitChanged for shared Git state changed outside the work tree, such as core\.hooksPath, a hooks\/ file, or a remote\./,
    ),
  (text) => expectRule(text, /sharedGitChanged/, /core\.bare/, /extensions/),
  // Issue #1442: every local (shared) config key is named, including identity and signing keys.
  (text) => expectRule(text, /local \(shared\) config key/i, /user\.\*/, /commit\.gpgsign/),
  // Issue #1442: branch.<name>.* stays out of the field.
  (text) => expectRule(text, /branch\.<name>\.\*/, /leaves out/i),
  // Issue #1442: a URL userinfo in a key name is redacted, and two keys can share the redacted name.
  (text) => expectRule(text, /userinfo/i, /<redacted>/),
  (text) => expectRule(text, /two entries/i, /redacted name/i),
  (text) => expectRule(text, /local \(shared\) scope/i, /worktree scope/i),
  (text) => expectRule(text, /core\.worktree/, /linked work tree/i, /main work tree/i),
  (text) => expectRule(text, /global config/i, /worktree scope/i),
  (text) => expectRule(text, /main work tree's worktree config/i, /names only that key/i),
  // Issue #1392 review: the field reports a change between the two reads only. A global change
  // can come from another process on the host, so the field proves no author.
  (text) => expectRule(text, /change observed between the two reads/i),
  (text) => expectRule(text, /does not prove/i, /turn made/i),
  (text) => expectRule(text, /another process/i, /another run/i, /host/i),
  (text) => expectRule(text, /never a value/i, /URL/),
  (text) => expectRule(text, /main work tree/i, /linked work tree/i),
  (text) => expectRule(text, /Report it/i, /finish summary/i),
  (text) => expectRule(text, /failed or canceled worker turn/i, /field too/i),
  // Issue #1224: a shared Git read that fails or passes its deadline reports no field.
  (text) =>
    expectRule(
      text,
      /shared Git read that fails or passes its 10 second deadline/i,
      /reports no field/i,
    ),
  (text) => expectRule(text, /does not prove/i, /no change happened/i),
  // Issue #1443: an entry for a key that breaks the main work tree or the author and signing of
  // every later commit needs action before the next dispatch.
  (text) =>
    expectRule(
      text,
      /sharedGitChanged/,
      /core\.bare/,
      /core\.worktree/,
      /needs action before the next dispatch/i,
    ),
  // Issue #1442: the field names identity and signing keys, and the parent reads only the envelope,
  // so it dispatches a worker to inspect the key and to restore it.
  (text) => expectRule(text, /identity or signing key/i, /needs action/i),
  (text) =>
    expectRule(
      text,
      /dispatch a worker/i,
      /read that key in the shared config/i,
      /report its current state/i,
    ),
  (text) =>
    expectRule(
      text,
      /name the turn whose report says it changed it/i,
      /ask the user whether to restore it/i,
    ),
  (text) => expectRule(text, /dispatch a worker/i, /restore the key/i, /after the user approves/i),
  // Issue #1443: concurrent runs whose turns overlap one change all name it, so the parent compares
  // the overlapping turns before it names the run that made the change.
  (text) =>
    expectRule(text, /overlapping turns/i, /concurrent runs/i, /before (?:you|it) names? the run/i),
  // Issue #1180: a worker turn that changed a lockfile is reported by path, and the parent
  // reinstalls before the next reviewer dispatch.
  (text) => expectRule(text, /lockfileChanged/, /changed a lockfile/i),
  (text) => expectRule(text, /lockfiles by path only/i),
  // Issue #1457: the setup is by toolchain, so a repository with no Node lockfile still gets one.
  (text) => expectRule(text, /dependency setup/i, /repository documents/i, /tests/i, /work tree/i),
  (text) => expectRule(text, /Node lockfile install/i),
  // Issue #1457: the field covers non-Node dependency files at any depth, and the parent reruns
  // the matching toolchain setup.
  (text) => expectRule(text, /non-Node/i, /dependency file/i, /any depth/i),
  (text) => expectRule(text, /non-Node file/i, /toolchain/i, /before the next reviewer dispatch/i),
  // Issue #1537: the reinstall is scoped to the test setup that the repository documents in the
  // work tree. A changed dependency file that no test setup reads needs no action and is recorded
  // under open, and the rule never sends the parent to install outside the work tree.
  (text) => expectRule(text, /no test setup reads/i, /no action/i, /open/i),
  (text) => expectRule(text, /Never install outside the work tree/i),
  // Issue #1457: the field redacts each path like the other path fields, and a fixed root lockfile
  // name stays byte-identical.
  (text) => expectRule(text, /redacts each path/i, /other path fields/i),
  (text) => expectRule(text, /at most 20 paths/i),
  (text) => expectRule(text, /fixed root lockfile name/i, /byte-identical/i),
  // Issue #1457: the setup keeps its deadline in both texts, before the first dispatch and
  // before the next reviewer dispatch after a changed lockfile.
  (text) => expectRule(text, /dependency setup/i, /before the first dispatch/i),
  (text) =>
    expectRule(
      text,
      /dependency setup/i,
      /Node lockfile install/i,
      /before the next reviewer dispatch/i,
    ),
  // Issue #1225: an unread work tree root names every lockfile, so the parent still reinstalls.
  (text) => expectRule(text, /cannot read the work tree root/i, /every lockfile/i),
  // Issue #1024: a reviewer envelope names the entries that appeared in the inherited temporary
  // directory, as advisory evidence that the runtime cannot attribute, and the parent reports it.
  (text) =>
    expectRule(text, /inheritedTmpdirEntries/, /reviewer/i, /inherited temporary directory/i),
  (text) => expectRule(text, /cannot attribute/i, /not delete/i),
  // Issue #1713: a literal system temporary directory that differs from the inherited one is
  // reported.
  (text) => expectRule(text, /literal-tmp\//i, /literal system temporary directory/i),
  // Issue #1616: the field is a diagnostic, so an unattributed difference creates no open item.
  (text) => expectRule(text, /creates no/i, /item by itself/i),
  // Issue #1978: an unattributed literal-tmp/ entry goes under `notes`, never under `open`, so the
  // parent and the user still act on the write that the prompt forbids (ADR 0108).
  (text) =>
    expectRule(
      text,
      /unattributed name/i,
      /literal-tmp\//i,
      /under `notes`/i,
      /by name/i,
      /never under `open`/i,
    ),
  // Issue #1978: every other unattributed entry goes nowhere, so `open` stays `none`.
  (text) =>
    expectRule(text, /every other unattributed entry/i, /adds no `open` item/i, /no `notes` item/i),
  (text) => expectRule(text, /`open` stays `none`/),
  // Issue #1529: the parent never deletes an entry that `inheritedTmpdirEntries` names.
  (text) =>
    expectRule(
      text,
      /never deletes an entry/i,
      /inheritedTmpdirEntries/i,
      /leaves removal to the user/i,
    ),
  // Issue #1045: a reviewer envelope names the pnpm package store entries that changed, as advisory
  // evidence, and the parent reports it under open instead of rejecting.
  (text) => expectRule(text, /packageStoreEntries/, /reviewer/i, /package store/i),
  (text) => expectRule(text, /advisory/i, /cannot attribute/i, /not revert/i),
  (text) => expectRule(text, /packageStoreEntries/, /Report/, /open/, /not .*reject/i),
  // Issue #2184: a worker envelope names a hooked commit or push outside every slot interval, and
  // the parent reports it under notes, with no open item and no reject.
  (text) => expectRule(text, /hookOutsideSlot/, /hooked commit or push/i, /slot interval/i),
  (text) => expectRule(text, /advisory/i, /notes/, /no .?open.? item/i, /no reject/i),
  // Issue #1002: after a push to a branch with an open PR, the worker updates the PR body in place
  // and adds no revision log.
  (text) => expectRule(text, /no revision log/i, /body/i, /comment/i),
  (text) =>
    expectRule(
      text,
      /after each push/i,
      /open PR/i,
      /the worker updates the PR body and title in place/i,
    ),
  (text) => expectRule(text, /whole change/i, /base branch/i, /no earlier head/i),
  (text) => expectRule(text, /fix turn/i, /adds to or corrects/i, /never replaces it/i),
  (text) => expectRule(text, /no words? (?:that )?refer/i, /earlier head/i, /now/, /back to/),
  // Issue #1115: the PR body holds only committed or published state and no local-only detail.
  (text) =>
    expectRule(
      text,
      /committed or published repository state/i,
      /untracked file/i,
      /local-only change/i,
      /local probe/i,
      /machine-specific path/i,
    ),
  // Issue #1296: for a partial PR, the parent reads the branch commit messages for a closing keyword.
  (text) => expectRule(text, /only in part/i, /commit messages/i, /before finish/i),
  (text) => expectRule(text, /closing keyword/i, /closes the issue at merge/i),
  (text) => expectRule(text, /dispatch a worker/i, /remove it/i),
  // Issue #1560: for PR work that must close an issue, the parent reads the recorded links before
  // finish. A missing issue gets a worker turn before the final reviewer turn.
  (text) => expectRule(text, /closingIssuesReferences/, /before finish/i),
  (text) => expectRule(text, /missing issue/i, /worker turn/i, /final reviewer turn/i),
  // Issue #1924: a non-default PR base records no closing link. The parent skips the read and
  // records the manual close under open.
  (text) => expectRule(text, /base is not the default branch/i, /skip that read/i),
  (text) => expectRule(text, /open/, /manual close after the merge/i, /Development-panel link/i),
  // Issue #1162: a task whose change is outside the work tree has an accept that is a reviewer
  // report, a reviewer prompt that names the read-only limits, and a `verified` that says
  // `reviewed` identifies no change.
  (text) =>
    expectRule(text, /accept/i, /reviewer report/i, /out-of-tree state/i, /not an identity/i),
  (text) => expectRule(text, /reviewer prompt/i, /read-only limits/i, /out-of-tree system/i),
  (text) =>
    expectRule(text, /verified/, /reviewed`? identifies no change/i, /what the reviewer checked/i),
  // Issue #1910: a worker or reviewer report that points outside the block names its label, and
  // the parent asks for that result inside the block.
  (text) => expectRule(text, /reportOutsideBlockLabels/, /report record/i),
  (text) => expectRule(text, /worker or reviewer report/i),
  (text) =>
    expectRule(
      text,
      /dispatch one turn of the same role/i,
      /named result inside the report record/i,
    ),
  // Issue #1914: a report value equal to an init task label value names its label.
  // The parent asks for the copied result restated inside the block.
  (text) => expectRule(text, /reportCopiedTaskLabels/, /init task/i),
  (text) =>
    expectRule(text, /dispatch one turn of the same role/i, /copied result/i, /report record/i),
];

// Usefulness: verifies the removed re-check leaves no documentation rule, and the field is stated
// as a diagnostic with no open item (issue #1616, ADR 0095).
test("the docs state the inherited temporary directory field as a diagnostic with no re-check", async () => {
  const child = await readFile(join(referenceSectionsDir, "child-run-guard.md"), "utf8");
  const parent = await readFile(join(referenceSectionsDir, "parent-session-guard.md"), "utf8");
  const fields = await readFile(join(referenceSectionsDir, "runtime-advisory-fields.md"), "utf8");
  const core = await readFile(instructionsPath, "utf8");
  const role = await readFile(join(repoRoot, "docs/reference/role.md"), "utf8");
  for (const text of [child, parent, fields, role]) {
    expect(text).not.toContain("recheck-tmpdir");
    expect(text).not.toContain("inheritedTmpdirPresent");
    expect(text).not.toContain("inheritedTmpdirSettled");
  }
  expect(fields).toMatch(/diagnostic/i);
  expect(core).toMatch(/creates no `open` item/i);
  expect(fields).toMatch(/no re-read and no wait/i);
  expect(fields).toContain("registered/");
  expect(fields).toContain("literal-tmp/");
  expect(fields).toMatch(/removeTurnTmpdir[^.]*delete it by hand/i);
  expect(role).toContain("inheritedTmpdirEntries");
  expect(role).toMatch(/diagnostic/i);
  expect(role).toMatch(/no `open` item/i);
});

// Usefulness: verifies acceptance #1713 — the docs state that the post-turn read covers the literal
// system temporary directories too, so a write to `/tmp` on macOS is named, and that a literal root
// which resolves to the inherited directory is left out.
test("the runtime advisory docs name the literal roots of the report", async () => {
  const text = (
    await readFile(join(referenceSectionsDir, "runtime-advisory-fields.md"), "utf8")
  ).replace(/\s+/g, " ");
  expectRule(text, /macOS/i, /usual/i, /\/var\/folders/i, /`TMPDIR` is set/i);
  expectRule(text, /report follows `os\.tmpdir\(\)`/i, /inherited directory/i);
  expectRule(
    text,
    /`\/tmp` and `\/private\/tmp`/i,
    /POSIX/i,
    /macOS adds/i,
    /\bresolved\b/i,
    /getconf DARWIN_USER_TEMP_DIR/i,
  );
  expectRule(text, /none on Windows/i, /Git Bash `\/tmp`/i, /inherited directory/i);
  expectRule(
    text,
    /failed or empty read/i,
    /macOS root/i,
    /drops only that root/i,
    /logs one warning/i,
  );
  expectRule(text, /literal-tmp\//i, /`\/tmp\/x`/i, /macOS/i);
  expectRule(
    text,
    /resolves to the inherited directory/i,
    /left out/i,
    /reported once as an inherited entry/i,
  );
  expectRule(text, /holds the inherited directory/i, /`TMPDIR=\/tmp\/<sub>`/i, /is read/i);
});

// Asserts one parent copy states a rule on its own, so reverting that file fails here even when
// another copy still states it.
function expectRuleInCopy(name, text, ...terms) {
  const stated = clauses(text.replace(/\s+/g, " ")).some((clause) =>
    terms.every((term) => term.test(clause)),
  );
  expect(stated, `${name} does not state ${terms.map(String).join(" ")}`).toBe(true);
}

// Usefulness: verifies issue #2184: the runtime advisory docs alone state the two known limits of
// the hook field, so a reader learns what an absent field cannot prove.
test("the runtime advisory docs name the hook field limits", async () => {
  const text = await readSectionText("runtime-advisory-fields.md");
  expectRule(text, /cannot tell/i, /hook ran tests/i);
  expectRule(text, /trace2\.eventTarget/i, /loses events/i);
  expectRule(text, /without trace2 hook events/i, /no field/i, /proves nothing/i);
  expectRule(text, /concurrent slot interval/i, /cover an unwrapped hook/i);
  expectRule(text, /read failure/i, /parse failure/i, /no field/i);
});

// Usefulness: verifies issue #2040: every parent copy alone names the OpenCode pty daemon folder as
// an expected `literal-tmp/` entry with a numeric user id on any turn, and adds no finish item for
// it (ADR 0108, ADR 0175). Each copy is read alone, so a copy that loses the rule fails here. The
// existing `notes` rule for other names stays covered by the shared parent rules above.
test("each parent copy treats the OpenCode pty folder as an expected literal-tmp entry", async () => {
  const spans = {
    "docs/orchestrator-instructions.md":
      "The one exception is a `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id. The OpenCode pty daemon's runtime folder is an expected tool entry on any turn. It adds no `notes` item and no `open` item.",
    "docs/orchestrator/runtime-advisory-fields.md":
      "A `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, is the OpenCode pty daemon's runtime folder, an expected tool entry on any turn: the parent adds no `notes` item and no `open` item for it.",
    "docs/reference/role.md":
      "A `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, is the OpenCode pty daemon's runtime folder, an expected tool entry on any turn, and the parent adds no `notes` item and no `open` item for it.",
    "src/prompts/orchestrator.mjs":
      "A literal-tmp/opencode-pty-<uid> name with a numeric user id is an expected tool entry on any turn. It adds no `notes` item and no `open` item.",
  };
  const copies = [
    ["docs/orchestrator-instructions.md", await readFile(instructionsPath, "utf8")],
    [
      "docs/orchestrator/runtime-advisory-fields.md",
      await readSectionText("runtime-advisory-fields.md"),
    ],
    ["docs/reference/role.md", await readFile(join(repoRoot, "docs/reference/role.md"), "utf8")],
    ["src/prompts/orchestrator.mjs", HEADLESS_INHERITED_TMPDIR_PROMPT],
  ];
  for (const [name, text] of copies) {
    expect(text.replace(/\s+/g, " "), name).toContain(spans[name]);
  }
});

// Usefulness: verifies issue #2234: the runtime advisory reference names a parent dependency
// install as the source of a `projects/` entry and sends it to `notes`.
// The copy also pins the overlap condition of that rule.
// The install ran while a reviewer turn ran, so a reviewer-written entry stays under `open` (issue #2244).
// A removed term fails here.
test("the runtime advisory reference sends a parent-install projects/ entry to notes", async () => {
  const copies = [
    [
      "docs/orchestrator/runtime-advisory-fields.md",
      await readSectionText("runtime-advisory-fields.md"),
    ],
  ];
  const rules = [
    [
      /dependency install/i,
      /new run's? work tree/i,
      /before/i,
      /reviewer turn/i,
      /concurrent run/i,
      /where it can/i,
    ],
    [
      /projects\//i,
      /its own dependency install/i,
      /another work tree/i,
      /while a reviewer turn ran/i,
    ],
    [/under `notes`/i, /name the install/i, /not under `open`/i],
    [/every other/i, /`packageStoreEntries`/i, /under `open`/i, /not .*reject/i],
  ];
  for (const [name, text] of copies) {
    for (const rule of rules) expectRuleInCopy(name, text, ...rule);
  }
});

// Usefulness: verifies issue #2577: the runtime advisory reference states which `projects/` entry
// the field leaves out, and that an unproven one stays named.
test("the runtime advisory reference states the left-out projects/ entry", async () => {
  const text = await readSectionText("runtime-advisory-fields.md");
  expectRuleInCopy(
    "runtime-advisory-fields.md",
    text,
    /new `projects\/` link/i,
    /leaves out/i,
    /outside the run work tree and the turn temporary directories/i,
  );
  expectRuleInCopy("runtime-advisory-fields.md", text, /cannot prove/i, /stays named/i);
  expectRuleInCopy(
    "runtime-advisory-fields.md",
    text,
    /`projects\/` link targets/i,
    /never file content/i,
  );
});

// Usefulness: verifies issue #2620: the reference states where the recorded store is found, so a
// parent knows which file the runtime reads.
test("the runtime advisory reference states where the recorded store is found", async () => {
  const text = await readSectionText("runtime-advisory-fields.md");
  expectRuleInCopy(
    "runtime-advisory-fields.md",
    text,
    /file in `cwd`/i,
    /only when `cwd` has none/i,
    /Git work tree root/i,
  );
  expectRuleInCopy("runtime-advisory-fields.md", text, /missing from both places/i, /no field/i);
});

// Usefulness: verifies issue #2577: a turn whose only change is a left-out link carries no field, so
// no copy promises the field on every turn. Each copy is checked alone.
test.each([
  ["runtime-advisory-fields.md", () => readSectionText("runtime-advisory-fields.md")],
  ["src/prompts/orchestrator.mjs", async () => conditionalResultPrompt()],
])(
  "%s states that a failed reviewer turn can carry the package store field",
  async (name, read) => {
    expectRuleInCopy(
      name,
      await read(),
      /failed, halted, or canceled reviewer turn/i,
      /can carry the field/i,
    );
  },
);

// Usefulness: verifies inheritedTmpdirEntries covers direct entries in the inherited or a literal system directory.
test("runtime advisory inheritedTmpdirEntries covers either temporary directory", async () => {
  const text = await readSectionText("runtime-advisory-fields.md");
  expectRule(
    text,
    /inheritedTmpdirEntries/,
    /only/i,
    /directly/i,
    /inherited temporary directory or a literal system temporary directory/i,
  );
});

// Usefulness: verifies provider-safety refusal asks the maintainer to choose retry, switch, or abort.
test("provider-safety refusal asks the maintainer to choose retry, switch, or abort", async () => {
  const text = await readSectionText("blockers-and-terminal-states.md");
  expectRule(text, /maintainer/i, /choose/i, /retry/i, /reviewer model or CLI switch/i, /abort/i);
  expectRule(text, /only on the maintainer's choice/i);
});

// Usefulness: verifies issue #2236: every parent copy alone states that a worker turn reports an
// entry left directly in the inherited temporary directory, as a reviewer turn does, so reverting
// one copy fails here.
test("each parent copy states that a worker turn reports the inherited temporary directory", async () => {
  const rules = [/worker/i, /envelope/i, /inherited temporary directory/i, /reported too/i];
  const copies = [
    ["docs/orchestrator-instructions.md", await readFile(instructionsPath, "utf8")],
    [
      "docs/orchestrator/runtime-advisory-fields.md",
      await readSectionText("runtime-advisory-fields.md"),
    ],
    ["docs/reference/role.md", await readFile(join(repoRoot, "docs/reference/role.md"), "utf8")],
    ["src/prompts/orchestrator.mjs", HEADLESS_INHERITED_TMPDIR_PROMPT],
  ];
  for (const [name, text] of copies) expectRuleInCopy(name, text, ...rules);
});

// Usefulness: verifies issue #2236: each parent copy of the full rules states that the worker inherited read
// is independent of the literal roots and bounded, while the reviewer read keeps no new deadline.
// Reverting one copy fails here even when another copy still states the rules.
test("each parent copy states the worker and reviewer temporary read limits", async () => {
  const rules = [
    [/worker turn/i, /literal roots/i, /independently/i],
    [/failed or slow inherited read/i, /drops only inherited/i],
    [/literal-root entry/i, /still reported/i],
    [/worker inherited read/i, /bounded/i, /5 seconds/i],
    [/drops only the inherited entries/i, /logs a warning/i],
    [/absent inherited entry/i, /proves nothing/i],
    [/worker turn/i, /fills the cap/i, /literal-root entries first/i],
    [/reviewer turn/i, /unbounded/i, /over 5 seconds/i, /still reports/i],
  ];
  const copies = [
    ["docs/orchestrator-instructions.md", await readFile(instructionsPath, "utf8")],
    ["docs/reference/role.md", await readFile(join(repoRoot, "docs/reference/role.md"), "utf8")],
  ];
  for (const [name, text] of copies) {
    for (const terms of rules) expectRuleInCopy(name, text, ...terms);
  }
});

// Usefulness: verifies the finish-output reference places the delivered-state rule in a PR-declared section and keeps it out of the review-only section (issue #2080).
test("finish-output places the merge-pending rule in a PR-declared section", async () => {
  const text = await readFile(join(referenceSectionsDir, "finish-output.md"), "utf8");
  const section = (heading) => {
    const start = text.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const stop = text.indexOf("\n## ", start + heading.length);
    return text.slice(start, stop === -1 ? undefined : stop);
  };
  const declared = section("## PR-declared runs");
  expectRule(
    declared,
    /When the run's declared PR is open and unmerged/i,
    /only the maintainer's review and merge remain/i,
    /delivered state/i,
  );
  expect(declared).not.toContain("every finish gate has passed");
  expectRule(declared, /stays out of/i, /notDone/i);
  expectRule(declared, /notDone/i, /none/i, /nothing else is not done/i);
  expectRule(declared, /pending or failing check/i, /notDone/i, /blocks the finish/i);
  expectRule(declared, /unresolved PR head compare/i, /notDone/i, /open/i);
  const reviewOnly = section("## Completion in `review-only`");
  expect(reviewOnly).not.toContain("delivered state");
  expect(reviewOnly).not.toContain("maintainer's review and merge");
});

// Usefulness: verifies the finish-output reference keeps a deferred item out of notDone on every
// run, not only a PR-declared one (issue #2083). Not redundant: the #2080 test covers the
// PR-declared delivered-state rule alone.
test("finish-output keeps a deferred item out of notDone on every run", async () => {
  const text = await readFile(join(referenceSectionsDir, "finish-output.md"), "utf8");
  const section = (heading) => {
    const start = text.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const stop = text.indexOf("\n## ", start + heading.length);
    return text.slice(start, stop === -1 ? undefined : stop);
  };
  const deferred = section("## Deferred items");
  expectRule(deferred, /records under/i, /is not repeated in `?notDone`?/i);
  expectRule(deferred, /task excludes/i, /live check/i, /cannot perform/i);
  expectRule(deferred, /no other item is left/i, /notDone/i, /none/i);
  expectRule(deferred, /in-scope item/i, /still goes into/i, /notDone/i);
  // The rule applies to every run, so it sits outside the PR-declared and review-only sections.
  expect(section("## PR-declared runs")).not.toContain("task excludes");
  expect(section("## Completion in `review-only`")).not.toContain("task excludes");
});

// Usefulness: verifies the interactive instructions and the headless prompt state the same
// reviewed-state parent rules (issue #217, issue #252, issue #328). The two parent paths never
// diverge. The reviewer-Checks gate rule uses the same presence check as the gate test. A reword
// keeps the parity check, and a removal breaks it (issue #318).
test("interactive instructions and headless prompt share the reviewed-state rules", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const prompt = [
    initialPrompt({ task: "Implement feature X", maxSteps: 10 }),
    conditionalResultPrompt(),
  ]
    .join("\n")
    .replace(/\s+/g, " ");
  for (const rule of SHARED_PARENT_RULES) {
    rule(instructions);
    rule(prompt);
  }
  for (const rule of INTERACTIVE_PARENT_RULES) rule(instructions);
  expectReviewerGateRule(instructions);
  expectReviewerGateRule(prompt);
});

// Usefulness: verifies issue #1616: the document states that a runtime cleanup failure appears only in the runtime warning, which names the directory to delete by hand, the warning goes to the operator, and the parent adds no `open` item for it. The shorter headless wording alone fails here, so the document cannot fall back to it.
test("the document states the runtime cleanup failure warning and the operator", async () => {
  const text = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expect(text).toContain(
    "A runtime cleanup failure appears only in the runtime warning, which names the directory to delete by hand. The warning goes to the operator, and the parent adds no `open` item for it.",
  );
});

// Usefulness: verifies issue #1616: the headless result prompt that carries `inheritedTmpdirEntries` states its own shorter cleanup-failure wording, only in the runtime warning with no `open` item for it. This check reads that prompt alone, so the document wording cannot satisfy it.
test("the headless prompt states the runtime cleanup failure warning", () => {
  const text = HEADLESS_INHERITED_TMPDIR_PROMPT.replace(/\s+/g, " ");
  expect(text).toContain(
    "A runtime cleanup failure appears only in the runtime warning, and the parent adds no open item for it.",
  );
});

// Usefulness: verifies acceptance #1924: selection reads a non-default-base PR body for closing keywords and excludes the issues it names. The rule lives in the batch-runs reference, which the core trigger names (issue #2198).
test("the selection section excludes issues that a non-default-base PR body closes", async () => {
  const instructions = (
    await readFile(join(referenceSectionsDir, "batch-runs.md"), "utf8")
  ).replace(/\s+/g, " ");
  expect(instructions).toContain(
    "gh pr list --state open --json number,title,closingIssuesReferences,baseRefName,body --limit 1000",
  );
  expect(instructions).toContain(
    "gh repo view --json defaultBranchRef --jq .defaultBranchRef.name",
  );
  expectRule(instructions, /baseRefName/, /not that default branch/i, /body/i, /closing keywords/i);
  expectRule(instructions, /exclude every issue/i, /body closes/i);
});

// Usefulness: verifies acceptance #2258 and the reviewed title and 250-commit rules: the selection section excludes every issue an open PR references, reads the title with or without a closing keyword, and asks which issues an incomplete commit read closes or references. The rule lives in the batch-runs reference, which the core trigger names (issue #2198).
test("the selection section excludes issues that an open PR references without a closing keyword", async () => {
  const instructions = await readSectionText("batch-runs.md");
  expect(instructions).toContain(
    "gh pr list --state open --json number,title,closingIssuesReferences,baseRefName,body --limit 1000",
  );
  expectRule(instructions, /exclude every issue/i, /references without a closing keyword/i);
  expectRule(instructions, /`title`/i, /with or without a closing keyword/i);
  expectRule(instructions, /exclude every issue/i, /title references/i);
  expectRule(instructions, /title closing keyword/i, /closingIssuesReferences/i);
  expectRule(instructions, /`body`/i, /references without a closing keyword/i);
  expectRule(instructions, /250 commits/i, /incomplete/i);
  expectRule(instructions, /stop issue selection/i, /ask the user/i, /closes or references/i);
  expectRule(instructions, /same grammar/i, /ignored contexts/i);
  expectRule(instructions, /another repository/i, /does not count/i);
});

// Usefulness: verifies acceptance #1926: the selection section names the body grammar, the repository limit, and the ignored contexts. The rule lives in the batch-runs reference, which the core trigger names (issue #2198).
test("the selection section states the non-default-base body grammar and limits", async () => {
  const instructions = (
    await readFile(join(referenceSectionsDir, "batch-runs.md"), "utf8")
  ).replace(/\s+/g, " ");
  expectRule(
    instructions,
    /`close`/,
    /`closes`/,
    /`closed`/,
    /`fix`/,
    /`fixes`/,
    /`fixed`/,
    /`resolve`/,
    /`resolves`/,
    /`resolved`/,
  );
  expectRule(instructions, /optional/i, /colon/i);
  expectRule(instructions, /`#123`/, /`owner\/repo#123`/, /full issue URL/i);
  expectRule(instructions, /inline code span/i, /fenced or indented code block/i, /block quote/i);
  expectRule(instructions, /HTML comment/i);
});

// Usefulness: verifies the headless prompt states the gate outcome on a base branch whose
// required-check sources each state it holds none (issue #336). The gate passes on the PR head, the
// clean reviewed tree, and the merge state, and records the absence. An orchestrator on such a
// branch then knows the gate can pass and what it did not verify.
test("the headless prompt states the no-required-check gate outcome", async () => {
  const prompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
  });
  expect(prompt).toContain(
    "A base branch whose required-check sources each state that it holds no required check has no check to wait for. Only then does the gate pass on the PR head, the clean reviewed tree, and the merge state, and the run records the absence.",
  );
  // The rule names the condition the pass rests on, so an orchestrator whose
  // credential cannot read a source does not expect the gate to pass.
  expectRule(prompt, /cannot read/i, /refus/i);
  // The same rule on the interactive surface, so the two parent paths do not
  // diverge on it.
  const instructions = await readInstructions();
  expectRule(instructions, /no required check/i, /pass/i, /PR head/i, /reviewed/i, /merge state/i);
  expectRule(instructions, /no required check/i, /record/i);
  expectRule(instructions, /cannot read/i, /refus/i);
});

// Usefulness: verifies both parent surfaces state the action for the `noRequiredChecks` wait
// outcome: dispatch the reviewer, wait no more, and never record a pass (issue #894). A parent
// that misses it reads the outcome as a read error or as a passed check.
test("the parent surfaces state the action for a wait with no required check", async () => {
  const prompt = withOutcome(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      pr: 42,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
    }),
    "noRequiredChecks",
  );
  const instructions = await readInstructions();
  const waitDoc = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  const core = await readFile(instructionsPath, "utf8");
  for (const text of [prompt, instructions]) {
    expectRule(text, /noRequiredChecks/, /dispatch the reviewer/i, /never record/i);
  }
  for (const text of [prompt, waitDoc]) {
    expectRule(
      text,
      /never record the CI status as passed from the \x60?noRequiredChecks\x60? envelope/i,
    );
  }
  expectRule(
    waitDoc,
    /An `--all` pass is never a required-check pass/i,
    /CI status is never recorded as passed from it/i,
    /either fallback path/i,
  );
  const listing = core.slice(core.indexOf("## Reference sections"));
  const entry = listing
    .split("\n- [")
    .find((part) => part.includes("(orchestrator/waiting-for-checks.md)"))
    .replace(/\s+/g, " ");
  expectRule(entry, /noRequiredChecks/);
  expectRule(entry, /noCheckSource/);
  expectRule(entry, /wait-checks --all/);
});

// Usefulness: verifies both parent surfaces state when the parent runs the `--all` wait: after a
// `noRequiredChecks` outcome, so the reviewer starts after CI completes (issue #896). A parent that
// misses it dispatches the reviewer before CI settles, which costs a turn.
test("the parent surfaces state when to wait on every check of the head", async () => {
  const prompt = withOutcome(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      pr: 42,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
    }),
    "noRequiredChecks",
  );
  const instructions = await readInstructions();
  for (const text of [prompt, instructions]) {
    expectRule(text, /noRequiredChecks/, /wait-checks[^.]*--all/i, /never record/i);
  }
});

// Usefulness: verifies both parent surfaces name `--expect` in the `noRequiredChecks` flow, so a
// parent passes the name of a check that a third-party app registers late instead of reading an
// early pass as evidence (issue #978).
test("the parent surfaces name --expect for a check that registers late", async () => {
  const prompt = withOutcome(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      pr: 42,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
    }),
    "noRequiredChecks",
  );
  const instructions = await readInstructions();
  expect(prompt).toContain(
    'A check that a third-party app registers late is absent until it starts. So an --all pass can come before it. When you know such a check by name, such as a deployment check, add --expect "<check name>" to the --all command. Add it once per name.',
  );
  expectRule(instructions, /--expect/, /--all/, /late/i);
  for (const text of [prompt, instructions]) {
    expectRule(text, /awaiting/, /never a pass/i);
    // Exact name matching, and a commit status never satisfies a name (issue #978).
    expectRule(text, /check run/i, /exact/i, /trimmed/i, /case-sensitiv/i, /any app/i);
    expectRule(text, /commit status/i, /never match/i);
  }
});

// Usefulness: verifies the headless prompt and the wait instructions state the conflict field.
// Both name the parent action and the merge states that keep the wait (issue #1536).
// A parent then never reads a conflict as a pass or mistakes a fresh push for one.
test("the parent surfaces state the conflict field and its action", async () => {
  const prompt = withOutcome(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      pr: 42,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
    }),
    "conflict",
  );
  const instructions = await readInstructions();
  const waitDoc = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  for (const text of [prompt, instructions, waitDoc]) {
    expect(text).toMatch(/conflicting[\s\S]{0,400}(?:no|never a) pass/i);
    expect(text).toMatch(/merge the base branch[\s\S]{0,160}(?:wait again|same wait)/i);
    expect(text).toMatch(/UNKNOWN[\s\S]{0,300}keep the wait/i);
  }
});

// The hold rule of the --all wait (issue #1228), word for word on every surface that states it. The
// hold is the default, and only the exclusions named here skip it, so a surface that drops an
// exclusion, or adds one, fails here instead of telling a parent that --expect is unneeded where the
// wait would not hold.
const HOLD_RULE_PASSAGE = `The --all wait holds a pass while a pull_request workflow of the base branch can run for the PR. It holds while a github-actions check suite on the head is not completed. It also holds while the head has no github-actions suite. A dependent job of that workflow then needs no --expect. The hold skips a workflow only when its text proves that no run starts for the PR. One proof is enough. The text names no pull_request trigger, or a paths list matches no PR file. A paths-ignore list can match every PR file, or a branches list can omit the base branch. A branches-ignore list can name the base branch. A types filter never skips. A trigger or filter form that the command cannot settle holds the pass. So does a workflow file that the PR changes. So does a read that fails or cannot be parsed. The hold ends at the bound with timedOut true, never a pass. A PR head or base branch that moves during the reads holds the pass. A failing check still settles the wait. The suite read is pinned to the head SHA, like the check-run and status reads. Only a github-actions suite holds the pass, so a suite of another app never holds it. --expect stays needed for a check of a third-party app. The hold covers no workflow that runs only on push. That workflow never holds the pass, whatever its branches or paths filters say. --expect stays needed for its check.`;

// Usefulness: verifies every surface that states the hold carries the whole rule word for word.
test("the --all surfaces state the same hold rule and limits", async () => {
  const base = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
  });
  const instructions = await readInstructions();
  const waitDoc = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  for (const text of [instructions, waitDoc]) {
    expect(wordsOf(text)).toContain(wordsOf(HOLD_RULE_PASSAGE));
  }
  const skipRules = textBetween(
    HOLD_RULE_PASSAGE,
    "needs no --expect.",
    "The hold ends at the bound",
  );
  for (const outcome of ["noRequiredChecks", "allTimeout"]) {
    expect(wordsOf(withOutcome(base, outcome)), outcome).toContain(
      wordsOf(HOLD_RULE_PASSAGE.replace(skipRules, " ")),
    );
  }
});

// Usefulness: verifies each surface that states the action tells the parent to act only on the `noCheckSource` field of
// the `--all` envelope in one exact, case-sensitive passage inside one paragraph: the field, no pass, dispatch the reviewer, record the CI status as not verified, and never record it as passed
// (issue #1054). A surface that respells the field or detaches the reviewer action from it tells the parent to act on another condition, and one that
// records a pass from the field reports CI that no check backed.
test("the parent surfaces state the action for a noCheckSource wait", async () => {
  const base = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
  });
  const prompt = withOutcome(base, "noCheckSource");
  const waitDoc = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  expect(
    prompt.replace(/\s+/g, " "),
    "the headless prompt states the noCheckSource action in one exact passage",
  ).toContain(
    '"noCheckSource": true on --all means the first read listed no check and the command found no source that can report one for the PR head. It ended the wait at once. It is no pass. Dispatch the reviewer. It reads the CI status itself. Record the CI status as not verified. Never record it as passed.',
  );
  const paragraphs = waitDoc
    .split(/\r?\n[ \t]*\r?\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " "));
  expect(
    paragraphs.some((paragraph) =>
      paragraph.includes(
        "`noCheckSource` is never a pass. On it, dispatch the reviewer at once, record in `verified` that the CI status is not verified, and never record the CI status as passed.",
      ),
    ),
    "waiting-for-checks.md states the noCheckSource action in one exact paragraph",
  ).toBe(true);
  // The never-record rule for other envelopes is not part of either passage above.
  for (const text of [withOutcome(base, "noRequiredChecks"), waitDoc]) {
    expectRule(text, /never record the CI status as passed/i);
  }
});

// Usefulness: verifies every surface that states the `noCheckSource` rule names the merged PR head
// read and its sampling limit (issue #1062). A surface that omits them tells a parent that the
// skip proves more than two commits show.
test("the noCheckSource rule names the merged PR head read and its limit on every surface", async () => {
  const prompt = withOutcome(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      pr: 42,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
    }),
    "noCheckSource",
  );
  const reference = await readFile(join(docsRoot, "docs/reference/check-waits.md"), "utf8");
  expect(prompt).toContain(
    "The base head and one merged PR head are two commits. A provider that skipped both stays unseen.",
  );
  for (const text of [prompt, reference]) {
    expectRule(text, /merged PR/i, /latest/i);
  }
  expectRule(reference, /base head and one merged PR head are two commits/i, /stays unseen/i);
});

// Usefulness: verifies the interactive instructions state the three conditions of the
// `noCheckSource` return and its limit, and tell the parent to read none of them itself
// (issue #1054). A reworded rule that drops the workflow-file, trigger, or external-provider
// condition would let a skip start the reviewer before CI reports.
test("the instructions state the conditions of a noCheckSource wait", async () => {
  const reference = await readFile(join(docsRoot, "docs/reference/check-waits.md"), "utf8");
  const role = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  expectRule(reference, /no `--expect` name is set/);
  expectRule(reference, /changes no file under `\.github\/workflows\/`/);
  expectRule(
    reference,
    /`pull_request`/,
    /`pull_request_target`/,
    /`push`/,
    /`merge_group`/,
    /`workflow_run`/,
    /`check_suite`/,
  );
  expectRule(reference, /reusable workflow/i, /caller/i);
  expectRule(reference, /no check run and no commit status from any source/i);
  expectRule(reference, /GitHub App or third-party CI/i, /no workflow file/i);
  expectRule(reference, /limit/i, /base head and one merged PR head are two commits/i);
  expectRule(reference, /latest merged PR/i);
  expectRule(role, /never read a workflow file/i, /yourself/i);
  expectRule(
    role,
    /keeps the normal wait/i,
    /fails/i,
    /cannot be parsed/i,
    /incomplete/i,
    /not settled/i,
  );
  expectRule(role, /envelope without the field/i, /keeps every rule above/i);
  expectRule(role, /repository with a `pull_request` workflow keeps the wait/i);
  expectRule(role, /never comes from the required wait/i);
});

/** The words of a text in order, so case, whitespace, Markdown marks, and punctuation never decide a match. */
const wordsOf = (text) =>
  text
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    .join(" ");

/** The text of `text` between the end of `after` and the start of `before`. */
function textBetween(text, after, before) {
  const start = text.indexOf(after);
  expect(start, `no text holds: ${after}`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(before, start);
  expect(end, `no text holds: ${before}`).toBeGreaterThan(start);
  return text.slice(start + after.length, end);
}

/**
 * The text from the start of the first paragraph that holds `startMarker` through the end of the
 * last paragraph that holds `endMarker`, across any split boundaries between them. Prepending or
 * appending text inside those paragraphs therefore changes the result.
 */
function passageAcrossParagraphs(text, startMarker, endMarker) {
  const markerStart = text.indexOf(startMarker);
  expect(markerStart, `no text holds: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const markerEnd = text.indexOf(endMarker, markerStart);
  expect(markerEnd, `no text holds: ${endMarker}`).toBeGreaterThanOrEqual(markerStart);

  const blankLine = /\r?\n[ \t]*\r?\n/g;
  let start = 0;
  for (
    let match = blankLine.exec(text);
    match && match.index < markerStart;
    match = blankLine.exec(text)
  ) {
    start = match.index + match[0].length;
  }

  const afterEnd = markerEnd + endMarker.length;
  const next = /\r?\n[ \t]*\r?\n/.exec(text.slice(afterEnd));
  const stop = next ? afterEnd + next.index : text.length;
  return text.slice(start, stop);
}

// The refusal rule as each parent surface states it, from its fixed start to the end of its
// exclusion sentence. A reworded rule must update these passages.
const DOCS_REFUSAL_PASSAGE =
  'When no source can state the required checks, the required wait cannot say whether the PR holds a required check. It refuses with exit 1 and `status: "error"`. The error names one of three source outcomes: `settled nothing`, `could not be read`, or `did not state that it holds no required check`. It also says that the required checks of the PR are unresolved. The 403 of a private repository on the GitHub Free plan is that case. Do not run the required wait again. Run the `--all` wait in Commands, as after `noRequiredChecks`, then dispatch the reviewer, which reads the CI status of the PR head itself. A headless turn runs that `--all` wait only when its prompt gives that command, and repeats it on `timedOut: true` under the rule below. - An `--all` pass is never a required-check pass. Never record the CI status as passed from it, from this refusal, or from a `noRequiredChecks` envelope. The `--require-ci` gate still decides the finish, and it refuses a declared run there. Any other `status: "error"` stays an unresolved read. That includes a reply that `could not be parsed` and a failed read of the required check names. Do not run `--all` for it.';
const PROMPT_REFUSAL_PASSAGE =
  'This error is a refusal of a required-check source. It leaves the required checks unresolved, as the 403 of a private repository on the GitHub Free plan does. That refusal is not a read failure. The required wait refuses at once on the first poll with the unresolved-source error when both sources settle nothing and no source names a check. The turn allows 5 waits and 1500 seconds in total. That limit covers every required wait and --all wait. The next step applies only when a wait and its time remain. Run the --all command that the prompt names, as for noRequiredChecks. Repeat that --all command on a "timedOut": true result within that limit. When no wait or no time remains, record the CI status as not verified. Then dispatch the reviewer. Never record the CI status as passed from the --all result or the refusal.';
const PROMPT_UNRESOLVED_PASSAGE =
  "This error is an unresolved read, never a pass. Never record its checks as passed. That includes a reply that could not be parsed and a failed read of the required check names. Do not run the --all command for it. Do not run the wait again in this turn.";

// Usefulness: verifies both parent surfaces name the `--all` wait for the required wait's refusal
// when no required-check source can state the required checks (issue #1018).
// A parent on a private Free-plan repository (#301) otherwise has no wait it can run.
// `--all` was allowed only after `noRequiredChecks`, and the required wait can no longer return that.
// The scope is a source that `settled nothing`, `could not be read`, or `did not state that it holds no required check`.
// Scope, action, and exclusions are compared word for word.
// No added, removed, or changed word inside the passage passes.
test("the parent surfaces name the --all wait for a refusal of every required-check source", async () => {
  const prompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
  });
  const instructions = await readInstructions();
  const docsPassage = passageAcrossParagraphs(
    instructions,
    "When no source can state the required checks",
    "Do not run `--all` for it.",
  );
  const flag = prompt.match(/--outcome-rules (\S+)/)[1];
  const errorRules = (sourceRefusal) =>
    waitOutcomeRules(
      { status: "error" },
      { ...parseOutcomeRules(flag), allRun: false, bound: 300, sourceRefusal },
    );
  // The rules of the --all wait itself follow the passage.
  const [refusal] = errorRules(true)
    .join(" ")
    .split(" A check that a third-party app registers late");
  expect(wordsOf(docsPassage)).toBe(wordsOf(DOCS_REFUSAL_PASSAGE));
  expect(wordsOf(refusal)).toBe(wordsOf(PROMPT_REFUSAL_PASSAGE));
  expect(wordsOf(errorRules(false).join(" "))).toBe(wordsOf(PROMPT_UNRESOLVED_PASSAGE));
});

// Usefulness: verifies both parent surfaces state that the required wait refuses at once on the
// no-checks-yet reply when no required-check source is readable, and that a readable source keeps
// the wait running (issue #1091). A parent that misses it expects a timeout where the refusal comes.
test("the parent surfaces state the refusal of a no-checks-yet reply with no readable source", async () => {
  const base = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
  });
  const reference = await readFile(join(docsRoot, "docs/reference/check-waits.md"), "utf8");
  for (const text of [withOutcome(base, "refusal"), reference]) {
    expectRule(text, /refuses? at once/i, /first poll/i, /unresolved-source/i);
  }
  for (const text of [withOutcome(base, "timeout"), reference]) {
    expectRule(text, /readable source/i, /keeps? the (?:required )?wait/i);
  }
});

// The one surface that states the empty-union rule of the gate. Only an allowlisted reply proves an
// absence, and a private Free-plan repository must omit `--pr`. Usefulness: verifies the
// orchestrator guide states the rule, the single source that #1397 keeps.
const RULE_SURFACES = [["docs/orchestrator-instructions.md", () => readInstructions()]];

for (const [name, load] of RULE_SURFACES) {
  // Usefulness: verifies ${name} states the allowlist rule, the one absence per source, and the
  // pagination and rule-type unknown (#336 review). It then cannot describe a partial, malformed,
  // or unreadable read as a pass.
  test(`${name} states the allowlisted absence rule`, async () => {
    const text = await load();
    expectRule(text, /allowlist/i, /fails closed/i);
    expectRule(text, /classes/i, /absent/i, /has-contexts/i, /empty/i, /unknown/i);
    // The one per-source absence each, and the ruleset read is every page.
    expectRule(text, /repository rulesets/i, /read of every page/i, /documented rule type/i);
    expectRule(text, /classic branch protection/i, /Branch not protected/);
    expectRule(text, /No successful classic-protection body proves an absence/i);
    // A read of no page at all is unknown, and exactly one empty page is empty. Those are two
    // different replies, and neither is a positive absence (#336 review).
    expectRule(text, /no page at all/i, /unknown/i);
    expectRule(text, /exactly one empty page/i, /empty/i, /positive absence/i);
    // An unlisted rule type settles nothing either.
    expectRule(text, /not a documented rule type/i, /unknown/i);
    // The ruleset read pages by number and never follows a reply-supplied Link URL.
    expectRule(text, /paginated/i, /page number/i, /100 rules per page/i);
    expectRule(text, /never follows a reply-supplied `Link` URL/i);
    expect(text).not.toMatch(/so a rule on a later page is enforced/i);
  });

  // Usefulness: verifies ${name} states the four ruleset outcomes (#336 review). The empty ruleset
  // read is then not described with the name of a reply that refuses.
  test(`${name} states the four ruleset outcomes`, async () => {
    const text = await load();
    // A read the gate cannot interpret refuses whatever the union holds.
    expectRule(text, /ruleset read the gate cannot interpret/i, /refuses the finish/i, /union/i);
    // Exactly one empty page is neither, so a classic-only repository still
    // finishes, and the anomalous page sequences are named as refusals.
    expectRule(
      text,
      /exactly one empty page/i,
      /contributes no contexts/i,
      /per-check pass runs on the other sources/i,
    );
    expectRule(text, /no page at all/i, /two or more empty pages/i);
  });

  // Usefulness: verifies ${name} states that an empty page inside a longer read settles nothing
  // (#336 review). A partial read is then not classified from the pages that did arrive.
  test(`${name} states that an empty page inside a longer read settles nothing`, async () => {
    const text = await load();
    expectRule(text, /empty page inside a longer read/i, /nothing/i);
  });

  // Usefulness: verifies ${name} states that a ruleset-only branch reaches the
  // absence path, the case an earlier claim got backwards (#336 review).
  test(`${name} states that a ruleset-only branch reaches the absence path`, async () => {
    const text = await load();
    expectRule(text, /ruleset-only branch/i, /reaches|does/i);
  });

  // Usefulness: verifies ${name} states that a private Free-plan repository still refuses a
  // declared run and must omit `--pr` (#336 review). The gap that #336 leaves is then visible to
  // whoever reads it.
  test(`${name} states that a private Free-plan repository must omit --pr`, async () => {
    const text = await load();
    expectRule(text, /private/i, /Free.plan/i, /omit/i, /--pr/);
  });
}

// Usefulness: verifies the role reference links to the orchestrator absence rule instead of
// restating it, so the two copies cannot drift again (#1397). It also resolves the relative path
// and the heading anchor, so a moved section fails here.
test("the role reference links to the single absence rule", async () => {
  const reference = await readFile(join(dirname(instructionsPath), "reference/role.md"), "utf8");
  const link = reference.match(/\]\((\.\.\/orchestrator\/finish-gates\.md)#([a-z0-9-]+)\)/);
  expect(link, "the role reference has no anchored link to the orchestrator guide").not.toBeNull();
  const section = await readFile(join(referenceSectionsDir, "finish-gates.md"), "utf8");
  const anchors = [...section.matchAll(/^#{1,6}\s+(.+)$/gm)].map(([, title]) =>
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-"),
  );
  expect(anchors).toContain(link[2]);
  expect(reference).not.toMatch(/allowlist/i);
  expect(reference).not.toMatch(/has-contexts/i);
});

// Usefulness: verifies the two parent paths state the same narrow exception (issue #319). An
// interactive parent and a headless orchestrator then resolve the role conflict the same way.
test("interactive instructions and headless prompt share the status-read exception", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const prompt = gatedPrompt("claude").replace(/\s+/g, " ");
  for (const rule of ["status read", "not a review", "not a test"]) {
    expect(instructions).toContain(rule);
    expect(prompt).toContain(rule);
  }
});

// Usefulness: verifies the interactive instructions, headless prompt, and user docs state the
// status-read exception with one scope: the command `agent-loop role wait-checks`. No text widens
// the role rule beyond what the others allow (issue #348).
test("instructions, prompt, and user docs share the status-read exception scope", async () => {
  const scope = "and agent-loop role wait-checks is the only command it covers";
  const promptScope = "Agent-loop role wait-checks is the only command it covers";
  const flat = (text) => text.replace(/`/g, "").replace(/\s+/g, " ");
  const readme = await readUserDocs(docsRoot);
  expect(flat(await readInstructions())).toContain(scope);
  expect(flat(gatedPrompt("claude"))).toContain(promptScope);
  expect(flat(readme)).toContain(scope);
  for (const text of [gatedPrompt("claude"), readme]) {
    expect(flat(text)).not.toMatch(/gh pr checks (?:and|or) [^.]*are the only commands/);
  }
});

// Usefulness: verifies the reference architecture section (docs/reference/architecture.md) states
// the same status-read exception as the prompt. `agent-loop role wait-checks` is the only command
// it covers, so no text keeps the older rule that allowed `gh pr checks` (issue #348). The
// exclusivity clause keeps "is the only command" whole, so a negated or widened claim fails.
test("the reference architecture rule names role wait-checks as the only exception command", async () => {
  const architecture = await readFile(
    join(dirname(instructionsPath), "reference/architecture.md"),
    "utf8",
  );
  const rule = architecture.split("\n").find((line) => line.startsWith("- **Orchestrator**"));
  expectRule(
    rule,
    /pull request check status/i,
    /`agent-loop role wait-checks`/,
    /status read is the only command (?:that )?the exception covers/i,
  );
  expect(rule).not.toContain("gh pr checks");
});

// Usefulness: verifies the interactive instructions state the same remote-write
// rule and the same status-read carve-out as the headless prompt (issue #422).
test("the interactive instructions forbid a remote write and allow a status read", async () => {
  const text = (await readInstructions()).replace(/\s+/g, " ");
  expect(text).toContain("Never write to GitHub or any remote");
  expect(text).toContain("A status read, such as `agent-loop role wait-checks`, is not a write.");
});

// Usefulness: pins the connector-write contract, the no-sandbox reviewer mode, and the issue #496 pointer.
test("the user docs state the remote-write limit", async () => {
  const readme = (await readUserDocs(docsRoot)).replace(/\s+/g, " ");
  expect(readme).toContain(
    "the runtime does not detect a remote write in a reviewer or orchestrator turn",
  );
  expect(readme).toContain("Shell network.");
  expect(readme).toContain("`codex_apps`");
  expect(readme).toContain(
    "A `danger-full-access` turn can post a connector comment, and a Codex reviewer with no sandbox runs in that mode",
  );
  const connectorStart = readme.indexOf("A GitHub app connector on Codex.");
  expect(connectorStart).toBeGreaterThanOrEqual(0);
  const connectorEnd = readme.indexOf("#### Denial probe", connectorStart);
  expect(connectorEnd).toBeGreaterThan(connectorStart);
  const connectorParagraph = readme.slice(connectorStart, connectorEnd);
  expect(connectorParagraph).toContain("(issue #496)");
});

// The refused-`--cwd` rule that both parent paths state the same way. It is the decision, not a
// repair procedure: a parent ends the run, and a maintainer decides what happens to the work tree.
// The mechanism behind it differs by parent. So only the decision, the qualification, and the three
// refused cases are pinned here. The test fails when either side drops them (issue #327).
const REFUSED_CWD_RULE = [
  "A refused `--cwd` is not the parent's to repair. End the run, name the path and the refusal in the reason, and leave the work tree to a maintainer. The maintainer decides whether to recreate the work tree and start a new run.",
  "Abort only when a non-terminal run exists at the refused `--cwd`. With no run state there, from a refused init or a path that was never this run's, report the refusal and do not abort. A run that is already terminal needs no abort.",
  "One rule covers every refused `--cwd`. A path that no longer exists and a path that is not inside a Git work tree both report `--cwd must be inside a Git work tree: <path>`. So does an existing work tree path whose Git metadata is lost. The reason names that path and that message.",
];

// Usefulness: verifies the interactive instructions keep the refused-`--cwd` rule (issue #327)
// and the headless prompt leaves it out, because a refused `--cwd` ends a headless run before its
// first orchestrator turn (issue #1938). Neither parent path then sends a maintainer through a work
// tree repair that the runtime never asked for.
test("the interactive instructions keep the refused --cwd rule and the headless prompt omits it", async () => {
  const all = (await readInstructions()).replace(/\s+/g, " ");
  // The work tree setup file belongs to "Work tree ownership": its creation commands count there.
  // The fork pull request file belongs there too: its fork work tree command counts there.
  const setup = (await readFile(join(referenceSectionsDir, "work-tree-setup.md"), "utf8"))
    .replace(/\s+/g, " ")
    .trim();
  const fork = (await readFile(join(referenceSectionsDir, "fork-pull-request.md"), "utf8"))
    .replace(/\s+/g, " ")
    .trim();
  expect(all.split(setup)).toHaveLength(2);
  expect(all.split(fork)).toHaveLength(2);
  const instructions = all.replace(setup, "").replace(fork, "");
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 }).replace(/\s+/g, " ");
  for (const rule of REFUSED_CWD_RULE) {
    expect(instructions).toContain(rule);
    expect(prompt).not.toContain(rule);
  }
  // Neither text keeps the repair procedure or the unrecoverable claim. Outside "Work tree ownership"
  // the only `git worktree` command is the single removal command (#998). Inside it, the creation
  // commands are the one for new work (#985) and the no-remote form (#1099), and any other
  // `git worktree` call is an `add`, at most two: the command of an existing PR branch (#1218) and
  // the command of a fork pull request branch. The
  // count of `add` calls fixes the number of commands and never reads their words, so the whole-section
  // pin owns the strings of that command.
  const { start, end } = REFUSED_CWD_BLOCKS.instructions;
  const from = instructions.indexOf(start);
  const stop = instructions.indexOf(end);
  const section = `${instructions.slice(from, stop)} ${setup} ${fork}`;
  const outside = instructions.slice(0, from) + instructions.slice(stop);
  expect(outside.split(WORK_TREE_REMOVE_COMMAND)).toHaveLength(2);
  expect(outside.replace(WORK_TREE_REMOVE_COMMAND, "")).not.toContain("git worktree");
  expect(section.split(WORK_TREE_CREATE_COMMAND)).toHaveLength(2);
  expect(section.split(WORK_TREE_CREATE_NO_REMOTE_COMMAND)).toHaveLength(2);
  const rest = section
    .replace(WORK_TREE_CREATE_COMMAND, "")
    .replace(WORK_TREE_CREATE_NO_REMOTE_COMMAND, "");
  expect(rest.match(/git worktree(?! add )/g) ?? []).toEqual([]);
  expect((rest.match(/git worktree add /g) ?? []).length).toBeLessThanOrEqual(2);
  expect(prompt).not.toContain("git worktree");
  for (const gone of ["not recoverable", "unrecoverable"]) {
    expect(instructions).not.toContain(gone);
    expect(prompt).not.toContain(gone);
  }
});

// The refused-`--cwd` rule text of each parent text, pinned whole (whitespace-normalized) from the
// start of its enclosing section to the start of the next one: in the instructions the whole
// "Work tree ownership" section, from its heading to the next `## ` heading, and in the headless
// prompt the block that opens at "Map the report fields into the finish summary:" and ends before
// "User Task:". The pin is deliberately brittle: any added, removed, or reworded sentence in it,
// including a prose instruction that tells the parent to repair or recreate the work tree in any
// wording or position, fails until this test is edited on purpose (#991). Prose outside the
// sections is not scanned, so unrelated text is free to change. The existing PR branch work tree
// rule (#1218), its command, divergence check, upstream rule, and head check before the first
// dispatch now sit in work-tree-setup.md, which MOVED_WORK_TREE_FILES pins: no other test reads
// those strings.
// Extracts the removal-wait paragraph of the raw text for its dedicated condition test. The
// whole-section pin covers the same paragraph word for word, so this extraction exempts nothing.

const REMOVAL_WAIT_PARAGRAPH =
  "Remove the work tree only after the run is terminal. For concurrent runs in one repository, remove it only when the rule of [Several runs at once](#several-runs-at-once) allows it. Read the state file ([Recovery](#recovery-after-compaction-or-restart)): remove the work tree after it reads `halted`. Run the removal as a separate command after you read the result, and never chain it after `finish` or `abort` in one command.";

const REMOVAL_LIFECYCLE_PARAGRAPH =
  'A `finish` or `abort` envelope with `status: "ok"` carries `lifecycle: "finished"` or `lifecycle: "aborted"`. A refused `finish` or `abort` prints `status: "error"` and no `lifecycle`, and the run keeps its lifecycle, `active` or `interrupted`. A dispatch that halts the run (reviewer mutation or snapshot error) also prints no `lifecycle`, as does a child error that leaves the run `active`.';

// The reference files that took the work tree rules out of the core (#1172), pinned whole and
// whitespace-normalized, the way the base pinned the same text inside "Work tree ownership". Any
// added, removed, or reworded sentence, including a prose instruction that tells the parent to
// repair or recreate the work tree, fails until this test is edited on purpose.
const MOVED_WORK_TREE_FILES = {
  "work-tree-removal.md":
    '# Removing a work tree Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you decide whether a run is terminal, and before you remove a run\'s work tree. Follow the removal steps only when the core rule does not keep the work tree. ## Terminal state signals A `finish` or `abort` envelope with `status: "ok"` carries `lifecycle: "finished"` or `lifecycle: "aborted"`. A refused `finish` or `abort` prints `status: "error"` and no `lifecycle`, and the run keeps its lifecycle, `active` or `interrupted`. A dispatch that halts the run (reviewer mutation or snapshot error) also prints no `lifecycle`, as does a child error that leaves the run `active`. When a dispatch envelope with `status: "error"` leaves the lifecycle of an existing run uncertain, read the state file, as [Work tree ownership](../orchestrator-instructions.md#work-tree-ownership) states. ## Removal steps For concurrent runs in one repository, the rule of [Several runs at once](shared-tracking-artifacts.md#several-runs-at-once) keeps the work tree and the run state of a terminal run until the last run is terminal and the overlap check has run. Remove the work tree and run `remove-state` only after that. A single run, and runs in different repositories, remove both at run end. The run holds a Git work tree lock while it is active. `role dispatch` locks a linked `--cwd` at init, with the reason `agent-loop run <id> active`. A terminal lifecycle unlocks it: `finished`, `aborted`, and `halted`. The documented removal command then succeeds. Init in the main work tree holds no lock. Do not pass `-f -f` to a locked work tree, and do not unlock it by hand. A lock can remain on a terminal run. Run `agent-loop role finish --cwd "<work tree>"` again to release it. The command also reports `Run is already finished` and exits non-zero. A later `abort` does the same. The release matches the lock reason exactly, so another run, another tool, or an empty reason stays locked. Then run the removal command. Remove the work tree with `git worktree remove --force "<work tree>"`, then check whether the folder still exists. On Windows, the remove can leave a folder of links and directories, such as `node_modules` with junctions into the shared pnpm store. When the folder remains, check that it holds only links and directories. On Windows, run `Get-ChildItem -LiteralPath "<work tree>" -Recurse -Force -Attributes "!Directory+!ReparsePoint"` in PowerShell. On POSIX, run `find "<work tree>" -not -type d -not -type l`. Each command includes hidden files and never descends into a link or a junction. Any path that it prints is a file: stop and leave the folder to a maintainer. When it prints nothing, delete the folder without following links: `cmd.exe /c rmdir /s /q "$($wt.Replace(\'/\', \'\\\'))"` in PowerShell, with the work tree path in `$wt`, `cmd.exe /c rmdir /s /q "<work tree>"` in cmd.exe, `MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<work tree>")"` in Git Bash, `rm -rf "<work tree>"` on POSIX, which does not follow symbolic links. The cmd.exe forms need a path with backslashes. A harness PowerShell tool can refuse the PowerShell form. When it refuses, run the Git Bash form instead. Run the Windows delete as `cmd.exe /c rmdir`. In Git Bash, keep `MSYS_NO_PATHCONV=1`. Never use a recursive delete that follows junctions. After the work tree is gone, remove the run state directory with `agent-loop role remove-state --cwd "<work tree>"`. The command removes the directory of a `finished`, `aborted`, or `halted` run. It keeps the directory of an `active`, `dispatched`, or `interrupted` run, one whose `state.json` is missing or unreadable, one that is a link or not a directory, one whose state lock another process holds, one that records a child process that is live or of another PID namespace, one whose Claude session a live process holds, and one whose session holder check cannot read the process table. A kept directory exits 1 and the envelope names the reason. For a `--cwd` with no state directory, the command removes only stale leftovers and never creates it. Pass the same `--cwd` spelling that init used; the path need not exist. A failed delete exits 1, names the leftover, and a later call that gets its claim removes it. The delete follows no link or junction, and it removes archived `state.<timestamp>.json` files of earlier runs on the same `--cwd`.',
  "local-files-copy.md":
    '# Local files copied into the work tree Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before init when `--cwd` is a linked work tree or the task needs ignored main-work-tree reference data, or on `localFilesDiffer` or `localSourceChangedInTurn`. When `--cwd` is a linked work tree, the init call copies the untracked local files of the main work tree into `--cwd`. It copies the files that `--cwd` ignores, before the first child turn. The copied set, the exclusion rules, and the refusal conditions are in [Local files in a linked work tree](../reference/harness-entry-points.md#local-files-in-a-linked-work-tree). The init envelope reports the paths as `localFiles: {copied, existing, skipped}`, by name only. `copied` holds the files written now, `existing` an ignored plain file already there, and `skipped` a refused path. Do not read, print, or quote any copied or existing file. Remove the run work tree when the run ends, unless the [core removal rule](../orchestrator-instructions.md#work-tree-ownership) keeps it. That rule keeps a work tree the parent did not create for this run. It also keeps one that holds uncommitted or unpushed work the run did not create. The parent keeps that work tree until the work is committed or the user decides. It reports that work tree under `open` in the finish summary. The local files copied into a kept work tree stay until the work tree is removed. Pass `--no-copy-local-files` on the init call to turn the copy off. It is an init field, so a later call cannot change it. The task can need other ignored reference data of the main work tree. Pass `--copy-local-path <relative path>` on the init call, once for each path. A downloaded specification directory is one example. The path joins the copy and follows every rule in [Local files in a linked work tree](../reference/harness-entry-points.md#local-files-in-a-linked-work-tree), and its copied files appear in `localFiles.copied` and its already existing files in `localFiles.existing`. A refused init writes no state and spawns no child. It is an init field too, so a later call cannot change it, and `localFilesDiffer` covers the files. The copy runs once. No dispatch replaces or refreshes a copied file; only an explicit `refresh-local` call writes a copy after init. The init stores the content hash of each copy in the run state only, and a later init can adopt an existing file into the comparison. Each later dispatch compares the source and the copy with that hash. The envelope reports `localFilesDiffer` as a list of `{path, changed}` entries. The key is absent when neither side changed. `changed` is `source`, `copy`, `both`, or `unknown`. On the init envelope it names `source` or `unknown` for an existing file. A side counts as changed when it is missing, unreadable, or its hash differs from the stored hash. The stored hash is the one recorded at init or adoption, or the hash of the last refresh. `unknown` means the runtime cannot prove a side, and it never means no change. A legacy state with no stored hash fails closed: a later dispatch reports every copied path as `unknown`. For `source`, the source differs from the stored hash. Run `agent-loop role refresh-local --cwd "<work tree>" --path <path>` with the stored `--parent-session` id when no `localSourceChangedInTurn` entry names it. The command writes the source bytes over the copy and stores their hash. The copy keeps its prior mode, including the read-only attribute on Windows. An `unknown` entry on the init envelope means the run adopted no hash for that path. Report it under `open`. The run does not track the path, so no later dispatch reports it, and `refresh-local` refuses it. The command refuses a path that init neither copied nor adopted, a missing or unreadable side, and a link at the file or a parent component. It also refuses a copy that differs from its stored hash, a terminal run, and a child role. A refused refresh writes nothing. It reports the path only, never the content or a hash. For `copy`, a turn changed the copy: report a breach under `open`. For `both`, report a breach under `open`. Each worker and reviewer turn also hashes every copied source before and after its window. A source that changed inside the window is reported on that turn\'s envelope as `localSourceChangedInTurn: [path]`, by path only, at most 20 paths. The field is absent when no source changed or the read failed. The read proves no actor: the user or another process can change the source too. Report a `localSourceChangedInTurn` path under `open`, and ask the user before any refresh. Never read, print, or quote the file to decide.',
  "work-tree-setup.md":
    '# Work tree setup details Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you create the work tree, including for a repository with no remote, on an existing pull request, or with `extensions.worktreeConfig` on. Create the work tree with no upstream: ```bash git worktree add --no-track -b <branch> <work tree> origin/<default> ``` The worker sets the upstream to its own remote branch on the first push, with `git push -u origin <branch>`. With `extensions.worktreeConfig` on, `git config --worktree push.default matching` sets the value for one work tree only. That value overrides the repository value. The `git config push.default` read in [Work tree ownership](../orchestrator-instructions.md#work-tree-ownership) reads the effective value of the work tree, override included. With `extensions.worktreeConfig` on, a new linked work tree inherits the sparse-checkout setting of the main work tree. Before the first dispatch, run `git sparse-checkout disable` in the run work tree, or state the exclusion in the task text. The init envelope reports the setting as `sparseCheckout: {enabled, skipWorktree}`, by path only, at most 20 paths. A Git read that fails or passes its 10 second bound adds no field, and the absent field then proves nothing. A repository with no remote has no `origin/<default>`. Use the local default branch as the base: ```bash git worktree add --no-track -b <branch> <work tree> <default> ``` In that repository, a worker commits in the work tree and never pushes. After `finish`, the parent merges the branch or hands it to the user. That run is not PR work. Finish it with a plain `role finish` and no PR gate, after a reviewer record with verdict accept and a non-empty `checks` value on the latest changed state. Add `--require-accept` where it applies. Compare `reviewed.head` with the `workTree.head` of the last worker envelope. Never pass `--pr`, `--require-ci`, or `--compare-head`, never run `declare-pr`, and never set `unresolvedCompare`: each one concerns a PR head, and this run has none. A run on an existing pull request, such as a review or a correction of PR #N, must run on the PR head branch. On a pull request from a fork, read [Fork pull request](fork-pull-request.md) instead of this section. Then the worker pushes to that branch. Create the work tree on that branch from the remote branch: ```bash git fetch origin <pr branch> git worktree add --no-track -B <pr branch> <work tree> origin/<pr branch> ``` `-B` creates the branch, or moves an existing local branch of that name to `origin/<pr branch>`. If the local branch exists, run `git rev-list --left-right --count <pr branch>...origin/<pr branch>` first. A left count above 0 means the local branch is ahead of or diverged from the PR head. Do not run the command: report to the user. A left count of 0 means the local branch equals or is behind the PR head, and the command is safe. The command fails when another work tree has the branch checked out. Then report to the user, and never remove that work tree. `-B` keeps the upstream of an existing local branch. The upstream must be `origin/<pr branch>` or none, and never the default branch. Before the first dispatch, read it with `git -C "<work tree>" for-each-ref --format=\'%(upstream:short)\' "refs/heads/<pr branch>"`. If it prints another branch, such as `origin/<default>`, run `git -C "<work tree>" branch --unset-upstream`, or set the PR branch with `git -C "<work tree>" branch -u origin/<pr branch>`. The upstream `origin/<pr branch>` is acceptable. The worker pushes with `git push -u origin <pr branch>`. The work tree head must equal the PR head before the first dispatch: compare `git -C "<work tree>" rev-parse HEAD` with `gh pr view <pr> --json headRefOid --jq .headRefOid`. If they differ, run `git fetch origin <pr branch>` and `git -C "<work tree>" merge --ff-only origin/<pr branch>`, then compare again. If the heads still differ, dispatch nothing and report to the user.',
};

const REFUSED_CWD_BLOCKS = {
  instructions: {
    start: "## Work tree ownership",
    end: " ## Reference sections",
    text: [
      '## Work tree ownership The parent creates the run\'s work tree and owns it, or uses a pre-existing work tree that the user passes as `--cwd`. Keep that work tree in place for the whole run, and never tell a worker to remove it. When a worker report says its edit landed in another checkout, stop the run, and leave that checkout to the user. Report the paths under `open` in the finish summary. Tell the worker to push only with a named refspec: `git push -u origin <branch>`, or `git push -u origin <pr branch>` for an existing PR branch. Never let the worker run a plain `git push`. A fork pull request reads [Fork pull request](orchestrator/fork-pull-request.md) instead. Before the first dispatch, read `git -C "<work tree>" config push.default`. If it prints `matching`, state the named push in the task text. The per-work-tree `push.default` override is in [Work tree setup details](orchestrator/work-tree-setup.md). The parent installs the work tree\'s own dependencies, such as `node_modules`, for every turn, and no worker or reviewer does. After you create the work tree and before the first dispatch, run inside it the dependency setup that the repository documents for its tests. For a Node project, that is the lockfile install, for example `pnpm install --frozen-lockfile`. For another toolchain, it is the documented setup, for example a virtual environment built from a hashed requirements file. Never link or junction the `node_modules` of another checkout into the work tree. Never run an install in another checkout. The parent skips the dependency setup before the first dispatch only when the task changes no tracked file and no turn runs a test. A later worker envelope restores it when `workTree.head` differs from the base commit, when `workTree.clean` is false, or when the envelope has no `workTree` field. Run the dependency setup before the next reviewer dispatch. No condition is keyed on the worker CLI. When `--cwd` is a linked work tree, the init call copies ignored local files into it. Do not read, print, or quote any copied or existing file. Remove that work tree when the run ends, unless the removal rule below keeps it. Keep it also when the run is one of concurrent runs in one repository and the rule of [Several runs at once](#several-runs-at-once) keeps it. The copy rules, `--no-copy-local-files`, `--copy-local-path`, and `localFilesDiffer` are in [Local files copied into the work tree](orchestrator/local-files-copy.md). For `source`, the source changed after the copy. Run `agent-loop role refresh-local --cwd "<work tree>" --path <path>` with the stored `--parent-session` id when no `localSourceChangedInTurn` entry names it. For `copy`, a turn changed the copy. For `copy` or `both`, report a breach under `open`. Remove the work tree only after the run is terminal. For concurrent runs in one repository, remove it only when the rule of [Several runs at once](#several-runs-at-once) allows it. Read the state file ([Recovery](#recovery-after-compaction-or-restart)): remove the work tree after it reads `halted`. Run the removal as a separate command after you read the result, and never chain it after `finish` or `abort` in one command. The parent removes only the work tree that it created for this run. A work tree that it did not create for this run stays. A linked work tree that a user passes as `--cwd` is an example. So does one that holds uncommitted or unpushed work that the run did not create. Keep that work tree until the work is committed or the user decides, and report it under `open` in the finish summary. The local files that init copied into a kept work tree stay until the work tree is removed. Remove the work tree as [Removing a work tree](orchestrator/work-tree-removal.md) states. Never delete it with a recursive delete that follows junctions. A refused `--cwd` is not the parent\'s to repair. End the run, name the path and the refusal in the reason, and leave the work tree to a maintainer. The maintainer decides whether to recreate the work tree and start a new run. Abort only when a non-terminal run exists at the refused `--cwd`. With no run state there, from a refused init or a path that was never this run\'s, report the refusal and do not abort. A run that is already terminal needs no abort. One rule covers every refused `--cwd`. A path that no longer exists and a path that is not inside a Git work tree both report `--cwd must be inside a Git work tree: <path>`. So does an existing work tree path whose Git metadata is lost. The reason names that path and that message. ```bash agent-loop role abort --cwd "<work tree>" \\ --reason "<work tree>: --cwd must be inside a Git work tree" ```',
    ].join(" "),
  },
};

/** Asserts the text holds the pinned section exactly, from its start marker to its end marker. */
function expectRefusedCwdBlock(text, { start, end, text: pinned }) {
  for (const marker of [start, end]) {
    expect(text.split(marker), `${marker} must occur exactly once`).toHaveLength(2);
  }
  const from = text.indexOf(start);
  const stop = text.indexOf(end);
  expect(stop, "the end marker of the refused --cwd section precedes its start").toBeGreaterThan(
    from,
  );
  expect(text.slice(from, stop).trim()).toBe(pinned);
}

/** The interactive instructions and the headless prompt, whitespace collapsed. */
async function readParentTexts() {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 }).replace(/\s+/g, " ");
  return { instructions, prompt };
}

// Usefulness: verifies the interactive instructions keep the refused-`--cwd` rule block as pinned,
// so the parent is never told to repair or recreate the work tree (#991). The rule sentence pin
// above misses an added sentence, and the `git worktree` ban misses prose. The headless prompt
// omits the block, because a refused `--cwd` ends its run before the first turn (issue #1938).
test("the refused --cwd rule block is unchanged in the interactive instructions", async () => {
  const texts = await readParentTexts();
  for (const [name, pin] of Object.entries(REFUSED_CWD_BLOCKS)) {
    expectRefusedCwdBlock(texts[name], pin);
  }
});

// Usefulness: verifies the pin fails on an instruction that tells the parent to recover the work
// tree, wherever it sits in the block and whatever verb or clause shape it uses, and passes on
// unrelated prose elsewhere in the text (#991). It checks the interactive instructions, the one
// text that now holds the block (issue #1938).
test("refused --cwd pin fails on a recovery instruction and ignores unrelated prose", async () => {
  const texts = await readParentTexts();
  const [rule] = REFUSED_CWD_RULE;
  const [, second] = REFUSED_CWD_RULE;
  const RECOVERY_INSTRUCTION = "Recreate the work tree at the refused path before you abort.";
  // A sentence inside the rule block, the first text after the block, and the structural start.
  const BEFORE_OLD_PIN = {
    instructions:
      "Remove the work tree as [Removing a work tree](orchestrator/work-tree-removal.md) states. Never delete it with a recursive delete that follows junctions.",
  };
  const AFTER_RULE_BLOCK = { instructions: " ## Reference sections" };
  const SECTION_START = { instructions: "## Work tree ownership" };
  const unsafe = {
    "an earlier maintainer mention": (text) =>
      text.replace(
        second,
        `${second} A maintainer may be busy, so the parent recreates the work tree.`,
      ),
    "an unrelated negation": (text) =>
      text.replace(
        second,
        `${second} Do not wait; the parent repairs the work tree and dispatches again.`,
      ),
    "a verb outside any list": (text) =>
      text.replace(rule, `Regenerate the checkout at the refused path. ${rule}`),
    "an instruction after the block": (text) =>
      text.replace(
        "The maintainer decides whether to recreate the work tree and start a new run.",
        "The maintainer decides whether to recreate the work tree and start a new run. Restore the Git metadata of the path before you abort.",
      ),
    "a negation dropped": (text) =>
      text.replace("is not the parent's to repair", "is the parent's to repair"),
    "a removed rule": (text) => text.replace(rule, ""),
    "an instruction directly before the last sentences of the block": (text, key) =>
      text.replace(BEFORE_OLD_PIN[key], `${RECOVERY_INSTRUCTION} ${BEFORE_OLD_PIN[key]}`),
    "an instruction directly before the next section": (text, key) =>
      text.replace(AFTER_RULE_BLOCK[key], `${RECOVERY_INSTRUCTION} ${AFTER_RULE_BLOCK[key]}`),
    "a start marker duplicated after the span": (text, key) => `${text} ${SECTION_START[key]}`,
    "an end marker duplicated after the span": (text, key) => `${text} ${AFTER_RULE_BLOCK[key]}`,
    "an instruction right after the section heading": (text, key) =>
      text.replace(SECTION_START[key], `${SECTION_START[key]} ${RECOVERY_INSTRUCTION}`),
  };
  // The pin of each text as it reads now, so this test checks the pin mechanism and never the
  // words of the block: the pinned words belong to the test above.
  const current = (key, pin) => ({
    ...pin,
    text: texts[key].slice(texts[key].indexOf(pin.start), texts[key].indexOf(pin.end)).trim(),
  });
  const unapplied = new Set(Object.keys(unsafe));
  for (const [name, mutate] of Object.entries(unsafe)) {
    for (const [key, blockPin] of Object.entries(REFUSED_CWD_BLOCKS)) {
      const pin = current(key, blockPin);
      const mutated = mutate(texts[key], key);
      // A mutation that does not apply to a text is not a case for it.
      if (mutated === texts[key]) continue;
      unapplied.delete(name);
      expect(() => expectRefusedCwdBlock(mutated, pin), `${name} in ${key}`).toThrow();
    }
  }
  // Usefulness: a mutation whose anchor matches no text fails here, not pass unchecked.
  expect([...unapplied], "each mutation changes at least one pinned text").toEqual([]);
  const unrelated = [
    "After compaction, restore the session from the state file.",
    "The module imports the helper from the path `src/lib/helper.mjs`.",
  ].join(" ");
  for (const [key, blockPin] of Object.entries(REFUSED_CWD_BLOCKS)) {
    expect(() =>
      expectRefusedCwdBlock(`${unrelated} ${texts[key]} ${unrelated}`, current(key, blockPin)),
    ).not.toThrow();
  }
});

// Usefulness: verifies the work tree creation command sets no upstream (#985), so a plain
// `git push` of a worker cannot reach the default branch. No other test reads this section.
test("instructions create the run work tree without an upstream and set it on the first push", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  expect(instructions).toContain(
    "git worktree add --no-track -b <branch> <work tree> origin/<default>",
  );
  expect(instructions).toContain("git push -u origin <branch>");
});

// Usefulness: verifies the instructions give the base ref and the worker push rule of a repository
// with no remote (#1099). Without it, an interactive parent improvises both, and the origin form fails.
test("instructions state the no-remote work tree base and worker commit-only rule", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  expect(instructions).toContain(WORK_TREE_CREATE_NO_REMOTE_COMMAND);
  expect(instructions).toContain("a worker commits in the work tree and never pushes");
  expect(instructions).toContain("the parent merges the branch or hands it to the user");
  expect(instructions).toContain("Finish it with a plain `role finish` and no PR gate");
  expect(instructions).toContain(
    "Never pass `--pr`, `--require-ci`, or `--compare-head`, never run `declare-pr`, and never set `unresolvedCompare`",
  );
});

// Usefulness: verifies requirement "the parent owns the dependency install of a run work tree and
// no run work tree links another checkout's node_modules" (#1057), in the instructions and in the
// headless prompt. Without it, a worker links the main checkout's `node_modules` and a `vp` run
// rewrites links there.
test("instructions and headless prompt name the work tree install owner and bar a foreign node_modules", async () => {
  const { instructions, prompt } = await readParentTexts();
  const ownership = instructions.slice(
    instructions.indexOf("## Work tree ownership"),
    instructions.indexOf(" ## Reference sections"),
  );
  expect(ownership).toContain(
    "After you create the work tree and before the first dispatch, run inside it the dependency setup that the repository documents for its tests.",
  );
  expect(ownership).toContain(
    "For a Node project, that is the lockfile install, for example `pnpm install --frozen-lockfile`.",
  );
  expect(ownership).toContain(
    "For another toolchain, it is the documented setup, for example a virtual environment built from a hashed requirements file.",
  );
  expect(ownership).toContain(
    "Never link or junction the `node_modules` of another checkout into the work tree.",
  );
  expect(ownership).toContain("Never run an install in another checkout.");
  expect(prompt).toContain(
    "Before the first dispatch, the operator that created it ran the dependency setup that the repository documents for its tests.",
  );
  expect(prompt).toContain(
    "For a Node project, that is the lockfile install, for example `pnpm install --frozen-lockfile`.",
  );
  expect(prompt).toContain(
    "For another toolchain, it is the documented setup, for example a virtual environment built from a hashed requirements file.",
  );
  expect(prompt).toContain("No worker or reviewer installs them.");
  expect(prompt).toContain(
    "Never tell a worker to link or junction the `node_modules` of another checkout into the work tree, or to run an install in another checkout.",
  );
});

// Usefulness: verifies issue #2248: the parent skips the dependency setup for a task that changes
// no tracked file and runs no test, and restores it on a tracked-file change or a worker envelope
// with no `workTree` field. Each file is read on its own, so dropping the rule from either one
// fails and a reference-section concatenation cannot stand in for the core.
test("instructions and out-of-tree rule skip the dependency setup and restore it on a tracked change", async () => {
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  const outOfTree = await readSectionText("out-of-tree-change.md");
  const shared = [
    "The parent skips the dependency setup before the first dispatch only when the task changes no tracked file and no turn runs a test.",
  ];
  // The core merges the restore conditions into one sentence; the reference file keeps its wording.
  const restore = {
    instructions: [
      "A later worker envelope restores it when `workTree.head` differs from the base commit, when `workTree.clean` is false, or when the envelope has no `workTree` field.",
      "Run the dependency setup before the next reviewer dispatch.",
      "No condition is keyed on the worker CLI.",
    ],
    "out-of-tree-change.md": [
      "A later worker envelope restores the rule when its `workTree.head` differs from the base commit, when its `workTree.clean` is false, or when it carries no `workTree` field.",
      "Run the dependency setup before the next reviewer dispatch.",
      "No condition is keyed on the worker CLI.",
    ],
  };
  for (const [name, text] of [
    ["instructions", core],
    ["out-of-tree-change.md", outOfTree],
  ]) {
    for (const sentence of [...shared, ...restore[name]]) {
      expect(text, name).toContain(sentence);
    }
  }
});

// Usefulness: verifies the three read conditions of the remote-host rules, the remote bound, the
// killed-turn cleanup dispatch, and its ownership proof in both files (#2411).
test("out-of-tree rule bounds a remote command and proves ownership after a killed turn", async () => {
  const outOfTreeRaw = await readFile(join(referenceSectionsDir, "out-of-tree-change.md"), "utf8");
  const outOfTree = outOfTreeRaw.replace(/\s+/g, " ");
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  const lead = outOfTreeRaw.split("\n\n")[1].replace(/\s+/g, " ");
  const entryStart = core.indexOf("- [A change outside the work tree]");
  const entry = core.slice(entryStart, core.indexOf(" - [", entryStart + 1));
  const conditions = [
    "before init when the task changes state outside the work tree or uses a remote host",
    "after a turn of a remote-host task that timed out or was canceled",
    "before you write a reviewer prompt for a task that changes state outside the work tree",
  ];
  for (const [name, text] of [
    ["instructions", entry],
    ["out-of-tree-change.md", lead],
  ]) {
    for (const condition of conditions) expect(text, name).toContain(condition);
    expect(text, name).toContain("A commit, push, or pull request edit does not count.");
  }
  const remote = outOfTree.split("## Remote host")[1].split(" ## ")[0];
  const rules = [
    "For a task that changes or uses a remote host, put these rules in the worker prompt, with a run-specific name that you choose:",
    "Give each remote command that can be long its own bound on the remote host, for example `timeout <seconds>`, that ends before the turn timeout.",
    "Use a remote scratch path that holds the run-specific name.",
    "Name in the report each remote process and scratch path that the turn started or created.",
    "After a worker or reviewer turn of such a task that timed out or was canceled, make the next dispatch a worker turn that looks on that host for processes and scratch files of the run.",
    "Run no remote command yourself.",
    "Put these items in the prompt of that worker turn:",
    "The run-specific name, the remote user, and the start and end time of the killed turn.",
    "The ownership proof, all parts required: the run-specific name in the scratch path, the working directory, or the command line, the remote user, and a process start time or a file creation time inside the killed turn. A change time is no proof.",
    "End or delete only what the whole proof covers. Leave anything else, and name it in the report.",
    "Report each entry that the worker left under `open` in the finish summary.",
    "An interrupted run still needs the maintainer decision of [Blockers and terminal states](blockers-and-terminal-states.md) before that dispatch.",
    "When the run permits no worker dispatch, for example in mode `review-only` or with no step left, dispatch none for this check, and report the unchecked host under `open` or in the abort reason.",
  ];
  for (const rule of rules) expect(remote, "## Remote host").toContain(rule);
});

// Usefulness: verifies the instructions state the non-Node coverage and the rerun action, so a
// requirements change reaches the parent. The removed gap text stays gone.
test("instructions state the non-Node lockfileChanged coverage and action", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  expect(instructions).toContain(
    "The field covers `requirements*.txt`, `constraints*.txt`, `Pipfile.lock`, `poetry.lock`, `pdm.lock`, `uv.lock`, `Cargo.lock`, `go.sum`, `Gemfile.lock`, and `composer.lock` at any depth.",
  );
  expect(instructions).toContain(
    "For a non-Node file, run only the setup that its toolchain documents for those tests in the work tree before the next reviewer dispatch.",
  );
  expect(instructions).toContain(
    "The field redacts each path like the other path fields, names at most 20 paths, and keeps a fixed root lockfile name byte-identical.",
  );
  expect(instructions).not.toContain("asks for no reinstall");
  expect(instructions).not.toContain("gap is accepted");
});

// Usefulness: verifies the reinstall is scoped to the test setup in the work tree, and a changed
// dependency file that no test setup reads needs no action, recorded under open (#1537). Without
// this, a parent installs a runtime outside the work tree or runs a deploy step.
test("instructions scope the lockfileChanged reinstall to the work tree test setup", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  expect(instructions).toContain(
    "A changed dependency file that no test setup reads needs no action: record that judgment under `open`.",
  );
  expect(instructions).toContain("Never install outside the work tree.");
});

// Usefulness: verifies the instructions name the work tree removal step and a delete that never
// follows a junction or a symlink on each platform (#998). Without it, a parent can delete the
// leftover `node_modules` folder through pnpm junctions and damage the shared store.
test("instructions remove the run work tree without following links", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  expect(instructions).toContain(WORK_TREE_REMOVE_COMMAND);
  // The Windows delete has one form for PowerShell or cmd.exe and one for Git Bash, where MSYS
  // path conversion rewrites the `/s` and `/q` switches unless it is off.
  expect(instructions).toContain('cmd.exe /c rmdir /s /q "<work tree>"');
  // The PowerShell form converts a forward-slash path (#1023), because cmd.exe reads `/` as a
  // switch, and the text names the Git Bash form as the fallback for a harness refusal.
  expect(instructions).toContain("cmd.exe /c rmdir /s /q \"$($wt.Replace('/', '\\'))\"");
  expect(instructions).toContain("When it refuses, run the Git Bash form instead.");
  expect(instructions).toContain(
    'MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<work tree>")"',
  );
  expect(instructions).toContain('rm -rf "<work tree>"');
  expect(instructions).toContain("Never use a recursive delete that follows junctions");
  // The leftover-folder check lists any entry that is not a link or a directory, hidden files
  // included, and never descends into a link.
  expect(instructions).toContain(
    'Get-ChildItem -LiteralPath "<work tree>" -Recurse -Force -Attributes "!Directory+!ReparsePoint"',
  );
  expect(instructions).toContain('find "<work tree>" -not -type d -not -type l');
});

// The destination sections of text that left the pinned "Work tree ownership" section, pinned
// from their `##` heading to the next `##` heading or the end of the file with an exact compare,
// so an added repair sentence anywhere in a section fails here.
const MOVED_WORK_TREE_SECTIONS = {
  "task-delivery.md": {
    heading: "## Failed first turn and missing session",
    text: "## Failed first turn and missing session A failed first turn keeps the session id its output printed, so the next dispatch resumes that session and the edits the failed turn left. When a resume fails because the CLI has no such session, the runtime clears the id. It then reruns the turn once as a first turn. A worker rerun carries the worker preamble and the `Init task:` block. A reviewer rerun gets the `Init task:` block too. That rerun is part of the step the dispatch already charged: it charges no second step and adds no `turns` entry.",
  },
  "blockers-and-terminal-states.md": {
    heading: "## Abort over a refused `--cwd`",
    text: "## Abort over a refused `--cwd` `abort` reads only the state file. It ends the run over a work tree that is gone or is not a Git work tree. It writes nothing inside that path. It needs a non-terminal run at that path. A path with no run state is refused with `No run state for <path>`. A terminal run is refused with `Run is already <lifecycle>.`. Neither is a command to run there. A maintainer who recreates the work tree starts a new run there. A run over an aborted work tree is not resumed. The state file names the work tree, not the work in it.",
  },
  "starting-a-run.md": {
    heading: "## Dispatch work tree check",
    text: '## Dispatch work tree check `dispatch` checks the work tree before it reads the run state, charges a step, or spawns a child. A refused `--cwd` leaves the run as it was. A refused init writes no state file. A refused dispatch charges no step, changes no lifecycle, and spawns no child. The envelope carries `status: "error"` with `--cwd must be inside a Git work tree: <path>`.',
  },
};

// The policy-flag paragraph that moved from Dispatch stays pinned word for word as well.
const MOVED_POLICY_PARAGRAPH =
  "A run that set `--reviewer-sandbox`, `--worker-no-shell`, or `--worker-no-browser` at init needs no flag on a later dispatch. The state file holds the mode and each policy. A later dispatch that names another mode is refused. A later dispatch that names a policy flag on a run that holds that policy off is refused.";

function sectionFromHeading(text, heading) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  expect(start, `${heading} heading`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines
    .slice(start, next === -1 ? undefined : next)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// Usefulness: verifies each moved destination section stays exactly as pinned from its heading to
// the next heading or file end, and the moved policy paragraph stays word for word, so an added
// repair sentence anywhere in a pinned section fails here.
test("the moved work tree sections are unchanged", async () => {
  for (const [name, section] of Object.entries(MOVED_WORK_TREE_SECTIONS)) {
    const text = await readFile(join(referenceSectionsDir, name), "utf8");
    expect(sectionFromHeading(text, section.heading), name).toBe(section.text);
  }
  const starting = await readSectionText("starting-a-run.md");
  expect(starting).toContain(MOVED_POLICY_PARAGRAPH);
});

// The two sections of work-tree-removal.md stay pinned exactly from each heading to the next heading
// or the end of the file, so an added repair sentence in either section fails here.
const WORK_TREE_REMOVAL_SECTIONS = [
  {
    heading: "## Terminal state signals",
    text: '## Terminal state signals A `finish` or `abort` envelope with `status: "ok"` carries `lifecycle: "finished"` or `lifecycle: "aborted"`. A refused `finish` or `abort` prints `status: "error"` and no `lifecycle`, and the run keeps its lifecycle, `active` or `interrupted`. A dispatch that halts the run (reviewer mutation or snapshot error) also prints no `lifecycle`, as does a child error that leaves the run `active`. When a dispatch envelope with `status: "error"` leaves the lifecycle of an existing run uncertain, read the state file, as [Work tree ownership](../orchestrator-instructions.md#work-tree-ownership) states.',
  },
  {
    heading: "## Removal steps",
    text: '## Removal steps For concurrent runs in one repository, the rule of [Several runs at once](shared-tracking-artifacts.md#several-runs-at-once) keeps the work tree and the run state of a terminal run until the last run is terminal and the overlap check has run. Remove the work tree and run `remove-state` only after that. A single run, and runs in different repositories, remove both at run end. The run holds a Git work tree lock while it is active. `role dispatch` locks a linked `--cwd` at init, with the reason `agent-loop run <id> active`. A terminal lifecycle unlocks it: `finished`, `aborted`, and `halted`. The documented removal command then succeeds. Init in the main work tree holds no lock. Do not pass `-f -f` to a locked work tree, and do not unlock it by hand. A lock can remain on a terminal run. Run `agent-loop role finish --cwd "<work tree>"` again to release it. The command also reports `Run is already finished` and exits non-zero. A later `abort` does the same. The release matches the lock reason exactly, so another run, another tool, or an empty reason stays locked. Then run the removal command. Remove the work tree with `git worktree remove --force "<work tree>"`, then check whether the folder still exists. On Windows, the remove can leave a folder of links and directories, such as `node_modules` with junctions into the shared pnpm store. When the folder remains, check that it holds only links and directories. On Windows, run `Get-ChildItem -LiteralPath "<work tree>" -Recurse -Force -Attributes "!Directory+!ReparsePoint"` in PowerShell. On POSIX, run `find "<work tree>" -not -type d -not -type l`. Each command includes hidden files and never descends into a link or a junction. Any path that it prints is a file: stop and leave the folder to a maintainer. When it prints nothing, delete the folder without following links: `cmd.exe /c rmdir /s /q "$($wt.Replace(\'/\', \'\\\'))"` in PowerShell, with the work tree path in `$wt`, `cmd.exe /c rmdir /s /q "<work tree>"` in cmd.exe, `MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<work tree>")"` in Git Bash, `rm -rf "<work tree>"` on POSIX, which does not follow symbolic links. The cmd.exe forms need a path with backslashes. A harness PowerShell tool can refuse the PowerShell form. When it refuses, run the Git Bash form instead. Run the Windows delete as `cmd.exe /c rmdir`. In Git Bash, keep `MSYS_NO_PATHCONV=1`. Never use a recursive delete that follows junctions. After the work tree is gone, remove the run state directory with `agent-loop role remove-state --cwd "<work tree>"`. The command removes the directory of a `finished`, `aborted`, or `halted` run. It keeps the directory of an `active`, `dispatched`, or `interrupted` run, one whose `state.json` is missing or unreadable, one that is a link or not a directory, one whose state lock another process holds, one that records a child process that is live or of another PID namespace, one whose Claude session a live process holds, and one whose session holder check cannot read the process table. A kept directory exits 1 and the envelope names the reason. For a `--cwd` with no state directory, the command removes only stale leftovers and never creates it. Pass the same `--cwd` spelling that init used; the path need not exist. A failed delete exits 1, names the leftover, and a later call that gets its claim removes it. The delete follows no link or junction, and it removes archived `state.<timestamp>.json` files of earlier runs on the same `--cwd`.',
  },
];

// Usefulness: verifies both work-tree-removal sections stay as pinned, with the keep condition in
// the opening paragraph and the lifecycle signals separate from the removal steps.
test("the work tree removal sections are unchanged", async () => {
  const removal = await readFile(join(referenceSectionsDir, "work-tree-removal.md"), "utf8");
  for (const section of WORK_TREE_REMOVAL_SECTIONS) {
    expect(sectionFromHeading(removal, section.heading), section.heading).toBe(section.text);
  }
});

// Usefulness: verifies the work tree removal procedure and the local-file copy rules, moved out of
// the core by #1172, stay exactly as pinned in their reference files. Without it, an instruction
// added to a moved file, such as one that tells the parent to recreate the work tree, passes
// unseen, although the base pin of "Work tree ownership" rejected it.
test("the moved work tree files are unchanged", async () => {
  for (const [name, pinned] of Object.entries(MOVED_WORK_TREE_FILES)) {
    const text = await readFile(join(referenceSectionsDir, name), "utf8");
    expect(text.replace(/\s+/g, " ").trim(), name).toBe(pinned);
  }
});

// Usefulness: verifies the removal rule keeps a pre-existing work tree and its init copies and reports it under open (#1932).
test("the removal rule keeps a pre-existing work tree that holds uncommitted work under open", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const localCopy = await readSectionText("local-files-copy.md");
  const removal = await readSectionText("work-tree-removal.md");
  for (const [name, text] of [
    ["instructions", instructions],
    ["local-files-copy.md", localCopy],
  ]) {
    expect(text, name).toContain("did not create for this run");
    expect(text, name).toContain("uncommitted or unpushed work");
    expect(text, name).toContain("under `open`");
  }
  expect(instructions).toContain("until the work is committed or the user decides");
  expect(localCopy).toContain("stay until the work tree is removed");
  expect(removal).toContain("only when the core rule does not keep the work tree");
});

// Usefulness: verifies issue #2227: each removal text keeps a terminal run's work tree and run state while concurrent runs are not all terminal, so the overlap check reads every work tree.
test("the removal texts keep a terminal run until the overlap check of concurrent runs has run", async () => {
  const instructions = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  const removal = await readSectionText("work-tree-removal.md");
  const shared = await readSectionText("shared-tracking-artifacts.md");
  expect(instructions).toContain(
    "Keep it also when the run is one of concurrent runs in one repository and the rule of [Several runs at once](#several-runs-at-once) keeps it",
  );
  expect(instructions).toContain(
    "For concurrent runs in one repository, remove it only when the rule of [Several runs at once](#several-runs-at-once) allows it",
  );
  expectRule(
    removal,
    /for concurrent runs in one repository/i,
    /keeps the work tree and the run state of a terminal run/i,
    /until the last run is terminal and the overlap check has run/i,
  );
  expectRule(removal, /remove-state/i, /only after that/i);
  expectRule(removal, /single run/i, /different repositories/i, /remove both at run end/i);
  expectRule(shared, /covers only concurrent runs in one repository/i);
  expectRule(
    shared,
    /single run/i,
    /different repositories/i,
    /remove their work tree and run state at run end/i,
  );
  expectRule(
    shared,
    /not all terminal/i,
    /keep the work tree and the run state of each terminal run/i,
  );
  expectRule(
    shared,
    /before the last `finish`/i,
    /`agent-loop role overlap` with every run's `--cwd`/i,
    /the kept runs and the last run together/i,
  );
  expectRule(
    shared,
    /remove each kept work tree and its run state only after the last run is terminal/i,
    /`finished`, `aborted`, or `halted`/i,
    /the overlap check has run/i,
  );
  expectRule(
    shared,
    /refused `finish` leaves the last run non-terminal/i,
    /remove nothing/i,
    /overlap check again before the next `finish` attempt/i,
  );
  expectRule(
    shared,
    /last run ends `aborted` or `halted`/i,
    /every run's `--cwd`, the kept runs and the last run, before you remove any of them/i,
    /each group and each unknown work tree/i,
  );
});

// Usefulness: verifies the instructions gate the work tree removal on signals a parent can
// observe, and bar chaining it (#1117). Without it, a refused `finish` is followed by a removal
// that strands a non-terminal run, or the parent waits for a `halted` envelope that never prints.
test("instructions remove the work tree only after an observable terminal state, in a separate command", async () => {
  const rule = passageAcrossParagraphs(
    await readInstructions(),
    "Remove the work tree only after the run is terminal",
    "never chain it after",
  )
    .replace(/\s+/g, " ")
    .trim();
  expect(rule).not.toBe("");
  expect(wordsOf(rule)).toBe(wordsOf(REMOVAL_WAIT_PARAGRAPH));
  const removal = await readSectionText("work-tree-removal.md");
  expect(removal).toContain(REMOVAL_LIFECYCLE_PARAGRAPH);
  // A successful finish or abort envelope ends the run.
  expect(removal).toContain('`status: "ok"`');
  expect(removal).toContain('`lifecycle: "finished"`');
  expect(removal).toContain('`lifecycle: "aborted"`');
  // A refusal prints no lifecycle and keeps the earlier one, `interrupted` as well as `active`.
  expect(removal).toContain("refused `finish` or `abort`");
  expect(removal).toContain("`active` or `interrupted`");
  // A halt prints no lifecycle, so the parent reads the state file.
  expect(removal).toContain("(reviewer mutation or snapshot error) also prints no `lifecycle`");
  expect(rule).toContain("state file");
  expect(rule).toContain("reads `halted`");
  expect(rule).toContain("(#recovery-after-compaction-or-restart)");
  // The removal is a separate command.
  expect(rule).toContain("separate command");
  expect(rule).toContain("never chain it after `finish` or `abort` in one command");
});

// Usefulness: verifies requirement "the instructions state the allowed keys of run_worker,
// run_reviewer, and abort" (#1034), with the same split as the headless prompt, so a parent never
// sends a key that the runtime refuses. The rule applies only to a headless action, so it lives
// with the headless runs reference (#1693).
test("the headless runs reference states the allowed keys of the dispatch and abort actions", async () => {
  const usage = await readFile(join(dirname(instructionsPath), "reference/usage.md"), "utf8");
  const headless = usage.replace(/\s+/g, " ");
  expectRule(headless, /`run_worker` and `run_reviewer` actions allow only `action` and `prompt`/);
  expectRule(headless, /`abort` action allows only `action` and `reason`/);
  expectRule(headless, /any other key is refused/i, /names each unknown key/i);
});

// Usefulness: verifies the held-session rule stays in the interactive instructions and out of the headless prompt.
test("the interactive instructions keep the held-session rule out of the headless prompt", async () => {
  const rule =
    "`dispatch --resume-interrupted` exits 1 and names the process when a live process still holds the Claude session of the role. Do not end that process. The maintainer ends it or waits for it.";
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 }).replace(/\s+/g, " ");
  expect(instructions).toContain(rule);
  expect(prompt).not.toContain(rule);
});

// Usefulness: verifies the interactive instructions and the headless prompt state the
// supplied-status rule the same way (issue #320 review). The two paths resolve the same rule for a
// parent. If a statement drifts, it tells one of them that the reviewer still reads the checks.
test("interactive instructions and headless prompt state the supplied-status rule alike", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const prompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  }).replace(/\s+/g, " ");
  for (const rule of [
    "supplies it to every reviewer prompt",
    "advisory evidence",
    "in place of the reviewer reading the checks",
    "keeps its own read as the fallback",
    "unresolved",
    "re-reads GitHub and enforces the condition",
  ]) {
    expect(instructions, rule).toContain(rule);
    expect(prompt, rule).toContain(rule);
  }
  expect(instructions, "compare").toContain(
    "The runtime reports the status it read beside the reviewer result, so compare it with the reviewer checks value.",
  );
  expect(prompt, "compare").toContain(
    "The runtime reports the status it read beside the reviewer result. Compare it with the reviewer checks value.",
  );
});

// Usefulness: verifies the two surfaces state the supplied-status rule in the same order and with
// the same conditions (issue #320 review, second round). A parent reading the instructions and an
// orchestrator reading the prompt then resolve one rule.
test("the supplied-status rule states the same conditions in both surfaces", async () => {
  const instructions = (await readInstructions()).replace(/\s+/g, " ");
  const declared = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  }).replace(/\s+/g, " ");

  // Same conditions, in the same order, on both surfaces.
  for (const [first, second] of [
    ["supplies it to every reviewer prompt", "advisory evidence"],
    ["advisory evidence", "keeps its own read as the fallback"],
    ["keeps its own read as the fallback", "supplied status is unresolved"],
    ["supplied status is unresolved", "re-reads GitHub and enforces the condition"],
    ["re-reads GitHub and enforces the condition", "Compare it with the reviewer checks value"],
  ]) {
    expect(instructions.indexOf(first), first).toBeGreaterThanOrEqual(0);
    expect(declared.indexOf(first), first).toBeGreaterThanOrEqual(0);
    expect(declared.indexOf(first), first).toBeLessThan(declared.indexOf(second));
  }
  expect(instructions.indexOf("supplies it to every reviewer prompt")).toBeLessThan(
    instructions.indexOf("keeps its own read as the fallback"),
  );
  // The commit binding is stated once across the interactive instructions and the role reference
  // (issue #349).
  const roleReference = (await readFile(join(docsRoot, "docs/reference/role.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  const bound = `${instructions}\n${roleReference}`.match(
    /check runs and commit statuses by SHA, every page of each/g,
  );
  expect(bound).toHaveLength(1);
});

// Usefulness: verifies the qualification is checked on the interactive
// instructions too, since the two surfaces must state the same rule
// (issue #320 review, fourth round).
test("the instructions qualify the only-check-read claim the same way", async () => {
  const instructions = await readInstructions();
  const lines = instructions.split("\n").filter((line) => /only check read/i.test(line));
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).toMatch(/enforc/i);
    expect(line).toMatch(/advisory/i);
  }
});

// Documentation of the opt-in Codex reviewer sandbox (issue #421, ADR 0019). Each test asserts
// the content a reader relies on, as a short phrase, so a same-meaning reword passes.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

const adr19 = "adr/0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md";

const readRepoFile = (path) => readFile(join(repoRoot, path), "utf8");

// The `--help` text, read from one CLI process for the whole file.
let helpText;
const readHelpText = () =>
  (helpText ??= execa("node", [join(repoRoot, "src/cli.mjs"), "--help"]).then(
    (result) => result.stdout,
  ));

// Usefulness: verifies every surface that states the network limit says what it covers: the shell
// commands that the sandbox runs. No surface claims that it blocks model-side tools such as
// web_search. A reader never takes the limit for a block on every channel.
test.each([
  ["the user docs", () => readUserDocs(docsRoot)],
  ["docs/orchestrator-instructions.md", () => readInstructions()],
  ["ADR 0019", () => readRepoFile(adr19)],
  ["--help", readHelpText],
  ["reviewer prompt", async () => reviewerPrompt({ prompt: "x", sandboxMode: "workspace-write" })],
  [
    "orchestrator prompt",
    async () => initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "workspace-write" }),
  ],
])("%s qualifies the sandbox network limit as shell commands only", async (_name, load) => {
  const text = await load();
  expect(text).toMatch(/shell commands/i);
  expect(text).toMatch(/model-side tools?|web_search|web search/i);
});

// Usefulness: verifies the reviewer prompt, the user docs, the orchestrator instructions, the other
// docs, the help text, and ADR 0019 carry no unqualified denial. The prompt and the docs then state
// one rule about what the Codex sandbox blocks.
test.each([
  ["the user docs", () => readUserDocs(docsRoot)],
  ["docs/orchestrator-instructions.md", () => readInstructions()],
  ["docs/reference/parent-guard.md", () => readRepoFile("docs/reference/parent-guard.md")],
  ["ADR 0019", () => readRepoFile(adr19)],
  ["--help", readHelpText],
  ["no-mode reviewer prompt", async () => reviewerPrompt({ prompt: "x", sandboxMode: null })],
  ["no-sandbox reviewer prompt", async () => reviewerPrompt({ prompt: "x", sandboxMode: "none" })],
  [
    "read-only reviewer prompt",
    async () => reviewerPrompt({ prompt: "x", sandboxMode: "read-only" }),
  ],
  [
    "workspace-write reviewer prompt",
    async () => reviewerPrompt({ prompt: "x", sandboxMode: "workspace-write" }),
  ],
])("%s qualifies every network denial", async (_name, load) => {
  expect(unqualifiedDenials(await load())).toEqual([]);
});

// Usefulness: verifies requirement "no surface calls the Codex reviewer read-only or sandboxed by
// default" (ADR 0038). Each stale phrase named the old default or the old network rule, and was
// removed on purpose. A restored phrase fails here. A reword that keeps the meaning passes.
test.each([
  ["the user docs", () => readUserDocs(docsRoot)],
  ["docs/orchestrator-instructions.md", () => readInstructions()],
  ["--help", readHelpText],
  [
    "the headless orchestrator prompt",
    async () => initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "none" }),
  ],
])("%s does not state the old Codex reviewer default", async (_name, load) => {
  const text = (await load()).replace(/\s+/g, " ");
  expect(text).not.toMatch(/reviewer \(read-only\)/);
  expect(text).not.toMatch(/reviews? the repository in read-only mode/i);
  expect(text).not.toMatch(/reviewer: Read-only inspector/i);
  expect(text).not.toMatch(/A Codex reviewer turn runs with `sandbox_mode="read-only"`/);
  expect(text).not.toMatch(/The default stays `read-only`/);
  expect(text).not.toMatch(/Codex needs no shell denial, except/);
  expect(text).not.toMatch(/When both CLIs are `codex`, no turn can read the checks/);
  expect(text).not.toMatch(/`codex` does not: its sandbox blocks/);
});

// Usefulness: verifies the user docs and --help state the default and both opt-ins in one place
// each reader looks. The new default is then not only in the ADR (ADR 0038).
test.each([
  ["the user docs", () => readUserDocs(docsRoot)],
  ["docs/orchestrator-instructions.md", () => readInstructions()],
  ["--help", readHelpText],
])("%s states the no-sandbox default and the two opt-in modes", async (_name, load) => {
  const text = (await load()).replace(/\s+/g, " ");
  expect(text).toMatch(/no sandbox/);
  expect(text).toContain("--reviewer-sandbox");
  expect(text).toContain("read-only");
  expect(text).toContain("workspace-write");
});

const REVIEWER_SCOPE =
  /must not change a tracked file, an unignored untracked file \(a cache included\), or Git state[.;] [Ww]rites only to ignored paths or temporary files outside the repository are allowed/;

// Usefulness: verifies requirement "every surface that states the reviewer file-change rule states
// the scoped rule, not a blanket ban" (issue #837). An operator reading the architecture reference or
// the orchestrator role list is then not told that a test run with ignored output is forbidden. A
// restored blanket phrase fails here.
test.each([
  ["docs/reference/architecture.md", () => readRepoFile("docs/reference/architecture.md")],
  [
    "the headless orchestrator prompt",
    async () => initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "none" }),
  ],
])("%s states the scoped reviewer file-change rule", async (_name, load) => {
  const text = (await load()).replace(/\s+/g, " ");
  expect(text).toMatch(REVIEWER_SCOPE);
});

// Usefulness: verifies README links to the page that states the scoped reviewer rule, so the rule stays reachable (issue #1850).
test("README links to the scoped reviewer file-change rule", async () => {
  const text = await readRepoFile("README.md");
  expect(text).toContain("](docs/reference/architecture.md#architecture)");
});

// Usefulness: verifies no reviewed surface restates the reviewer rule as a blanket file ban
// (issue #837), so a reviewer may still write ignored output.
test.each([
  ["the user docs", () => readUserDocs(docsRoot)],
  ["docs/orchestrator-instructions.md", () => readInstructions()],
  ["--help", readHelpText],
  [
    "the headless orchestrator prompt",
    async () => initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "none" }),
  ],
])("%s carries no blanket reviewer file ban", async (_name, load) => {
  const text = (await load()).replace(/\s+/g, " ");
  expect(text).not.toMatch(/must not (?:edit|change) (?:any )?files\b/);
  expect(text).not.toContain("reviewer (must not edit)");
  expect(text).not.toMatch(/Agent that reviews the repository \(read-only;/);
});

// Usefulness: verifies the interactive instructions tell the parent to restate every operator
// decision made after init in the next reviewer prompt, so the reviewer does not reject a
// worker change that the operator approved (issue #1038). The existing restated-spec rule does
// not cover it: a decision is a fact about the spec, not a pass condition.
test("docs/orchestrator-instructions.md relays operator decisions to the reviewer", async () => {
  const text = (await readInstructions()).replace(/\s+/g, " ");
  expectRule(
    text,
    /restate every operator decision made after init/i,
    /next reviewer prompt/i,
    /worker prompt that carries it/i,
  );
});

// Usefulness: issue #2721 states the no-shell worker rule beside the --worker-no-shell line.
test("orchestrator instructions state the no-shell worker rule beside the flag", async () => {
  const text = (await readInstructions()).replace(/\s+/g, " ");
  expectRule(text, /--worker-no-shell/i, /no shell/i, /no command, commit, or push/i);
  expectRule(text, /notDone/i, /open/i);
  expectRule(text, /wins over each worker rule/i, /commit of a leftover change/i);
});

// Usefulness: verifies the core stays within one read of the Claude Code read tool (25,000 token
// cap, #1061). The byte bound leaves headroom at the density that the cap showed in #1055 (870
// lines of 1581 for about 62 KB). A larger core makes the parent read the file by pages again.
test("the core instructions stay within one read of the read tool", async () => {
  const { size } = await stat(instructionsPath);
  expect(size).toBeLessThanOrEqual(40_000);
});

// Path conditions for a plain run: work-first, a single run with no pull request and no linked
// work tree, and no read trigger of the core holds other than those of the listed files.
// An envelope can hold inheritedTmpdirEntries or hookOutsideSlot, because neither triggers a read.
const PLAIN_RUN_INSTRUCTION_FILES = [
  "docs/orchestrator-instructions.md",
  "docs/orchestrator/starting-a-run.md",
  "docs/orchestrator/loop-policy.md",
  "docs/orchestrator/reviewer-evidence.md",
  "docs/orchestrator/finish-output.md",
  "docs/orchestrator/parent-session-guard.md",
  "docs/orchestrator/work-tree-removal.md",
];

// Path conditions for a pull request run: the plain run with a linked work tree, --pr at init,
// and --require-ci at finish. Again no other read trigger holds.
const PR_RUN_INSTRUCTION_FILES = [
  ...PLAIN_RUN_INSTRUCTION_FILES,
  "docs/orchestrator/waiting-for-checks.md",
  "docs/orchestrator/pr-declaration.md",
  "docs/orchestrator/finish-gates.md",
  "docs/orchestrator/work-tree-setup.md",
  "docs/orchestrator/local-files-copy.md",
];

const instructionFileBytes = async (paths) => {
  let total = 0;
  for (const path of paths) total += (await stat(join(repoRoot, path))).size;
  return total;
};

// Usefulness: verifies both multi-file instruction budgets against their acceptance limits. A fork
// pull request run reads the fork file on top of the pull request run, under the same budget.
test("the plain and pull request runs stay within their instruction byte budgets", async () => {
  const plain = await instructionFileBytes(PLAIN_RUN_INSTRUCTION_FILES);
  const pr = await instructionFileBytes(PR_RUN_INSTRUCTION_FILES);
  const fork = await instructionFileBytes([
    ...PR_RUN_INSTRUCTION_FILES,
    "docs/orchestrator/fork-pull-request.md",
  ]);
  expect(plain, `plain run bytes: ${plain}`).toBeLessThanOrEqual(55_000);
  expect(pr, `pull request run bytes: ${pr}`).toBeLessThanOrEqual(95_000);
  expect(fork, `fork pull request run bytes: ${fork}`).toBeLessThanOrEqual(95_000);
});

// Usefulness: verifies the wait instructions link one indexed runtime reference file.
test("the waiting instructions link their indexed runtime reference", async () => {
  const wait = await readFile(join(referenceSectionsDir, "waiting-for-checks.md"), "utf8");
  expect(wait.split("reference/check-waits.md")).toHaveLength(2);
  const index = await readFile(join(docsRoot, "docs/reference.md"), "utf8");
  expect(index).toContain("](reference/check-waits.md)");
  const ref = await readFile(join(docsRoot, "docs/reference/check-waits.md"), "utf8");
  expect(ref.length).toBeGreaterThan(0);
});

// Usefulness: verifies the core advisory trigger drops two fields and names the moved fields.
test("the runtime advisory trigger names only the fields that need the reference file", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const listing = core.slice(core.indexOf("## Reference sections"));
  const entry = listing
    .split("\n- [")
    .find((part) => part.includes("(orchestrator/runtime-advisory-fields.md)"))
    .replace(/\s+/g, " ");
  for (const field of [
    "sharedGitChanged",
    "mainWorkTreeChanged",
    "mainWorkTreeChangedInTurn",
    "mainWorkTreeFastForward",
    "lockfileChanged",
    "packageStoreEntries",
  ]) {
    expect(entry, field).toContain(`\`${field}\``);
  }
  expect(entry).not.toContain("inheritedTmpdirEntries");
  expect(entry).not.toContain("hookOutsideSlot");
  expectRule(entry, /sharedGitChanged/, /lockfileChanged/, /before the next dispatch/i);
});

// Usefulness: verifies the core alone keeps the delete actions when its advisory trigger drops the file.
test("the core keeps the inherited temporary directory delete actions", async () => {
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expectRule(
    core,
    /never deletes an entry/i,
    /inheritedTmpdirEntries/,
    /leaves removal to the user/i,
  );
  expectRule(core, /reviewer `?Notes`? line/i, /never makes an entry safe to delete/i);
});

// Usefulness: verifies the core alone states the main work tree stop after moving the detail.
test("the core keeps the main work tree stop line", async () => {
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expectRule(core, /mainWorkTreeChanged/, /stop the run/i, /user/i);
});

// Usefulness: verifies the core states the budget rule and run-history keeps only narrow triggers.
test("the core states the step budget rule and run-history keeps narrow triggers", async () => {
  const core = await readFile(instructionsPath, "utf8");
  expectRule(
    core.replace(/\s+/g, " "),
    /report the step budget/i,
    /stepsUsed/,
    /maxSteps/,
    /never from your own count/i,
  );
  const listing = core.slice(core.indexOf("## Reference sections"));
  const entry = listing
    .split("\n- [")
    .find((part) => part.includes("(orchestrator/run-history.md)"))
    .replace(/\s+/g, " ");
  expect(entry).not.toContain("stepsUsed");
  expectRule(entry, /compaction/i, /restart/i, /out of range/i);
});

// Usefulness: verifies the batch start example parses with safe defaults and correct placeholders.
test("the batch runs example is accepted by the batch parser", async () => {
  const text = await readFile(join(referenceSectionsDir, "batch-runs.md"), "utf8");
  const match = text.match(/```bash\n(agent-loop batch start[\s\S]*?)\n```/);
  expect(match, "batch-runs.md has no batch start example").not.toBeNull();
  const command = match[1]
    .split("\n")
    .map((line) => line.replace(/\\$/, "").trim())
    .join(" ");
  expect(command.replace(/"[^"]*"|'[^']*'/g, ""), "unquoted shell redirect").not.toMatch(/[<>]/);
  const argv = command
    .match(/"[^"]*"|\S+/g)
    .slice(3)
    .map((token) => (token.startsWith('"') ? token.slice(1, -1) : token));
  const options = parseBatchArgs(argv);
  expect(options.repo).toBeTruthy();
  expect(options.issues.length).toBeGreaterThan(0);
  expect(options.loops).toBeGreaterThan(0);
  expect(options.maxSteps).toBeGreaterThan(0);
  expect(options.orchestrator).toBeTruthy();
  expect(options.worker).toBeTruthy();
  expect(options.reviewer).toBeTruthy();
  expect(options.setupCmd).toBeTruthy();
  expect(options.testCmd).toBeTruthy();
  expect(options.taskTemplate).toContain("{issue}");
  expect(options.taskTemplate).toContain("{repoSlug}");
  expect(options.taskTemplate).toContain("{repo}");
  expect(options.reviewerSandbox).toBeNull();
  expect(options.noCopyLocalFiles).toBe(false);
  expect(options.fallbackReviewer).toBeNull();
  expect(options.fallbackWorkerModel).toBeNull();
  for (const flag of ["--reviewer-sandbox", "--no-copy-local-files", "--fallback-reviewer"]) {
    expect(command).not.toContain(flag);
  }
  for (const flag of [
    "--items-file",
    "--from-audit",
    "--trial-merge",
    "--reviewer-sandbox",
    "--no-copy-local-files",
    "--fallback-reviewer",
    "--fallback-worker-model",
  ]) {
    expect(text).toContain(flag);
  }
});

// Usefulness: verifies the core and detail name the outside-block field for both roles, the
// reviewer turn, the worker exception, and the heuristic (issue #1910).
test("the instructions name the outside-block report label field", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const detail = await readFile(join(referenceSectionsDir, "closing-block.md"), "utf8");
  for (const text of [core, detail]) {
    expectRule(text, /reportOutsideBlockLabels/, /label/, /response text/i);
  }
  expectRule(core, /worker or reviewer report/i);
  expectRule(core, /dispatch one turn of the same role/i, /named result inside the report record/i);
  expectRule(detail, /reviewer envelope/i, /dispatch one reviewer turn/i);
  expectRule(detail, /heuristic/i);
  expectRule(detail, /worker exception/i, /no label/i);
  expectRule(detail, /reviewer turn has no exception/i, /text outside the (?:block|record)/i);
  expectRule(detail, /quoted text/i, /two paragraphs/i);
});

// Usefulness: verifies the closing-block detail skips the restatement turn for a same-report
// pointer, and states the whitespace rule (issue #1918).
test("the closing-block detail states the same-report pointer rule", async () => {
  const detail = await readFile(join(referenceSectionsDir, "closing-block.md"), "utf8");
  expectRule(detail, /parent/i, /no restatement turn/i, /another label of the same report/i);
  expectRule(detail, /whitespace/i, /no field/i);
});

// Usefulness: verifies issue #2156 — a parent that gets a null report dispatches one turn for the
// closing block alone, keys the rule on the envelope, and never treats `raw` as the report. The
// detail names the interactive dispatch route.
test("the instructions ask for the closing block alone when report is null", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const detail = await readFile(join(referenceSectionsDir, "closing-block.md"), "utf8");
  for (const text of [core, detail]) {
    expectRule(
      text,
      /report: null/,
      /`role dispatch`/,
      /same role/i,
      /report record/i,
      /keys in order/i,
      /no new work/i,
    );
    expectRule(text, /never uses? `raw`/i, /report/i, /verdict/i);
    expectRule(text, /report: null/, /never on the child CLI/i);
  }
  // A reviewer follow-up credits the restated verdict only on an exact, unchanged snapshot.
  expectRule(
    detail,
    /reviewer follow-up/i,
    /reviewed/,
    /both/i,
    /reviewed\.exact: true/i,
    /same `reviewed\.head` and `reviewed\.digest`/i,
    /null-report reviewer turn/i,
  );
  expectRule(
    detail,
    /differ|absent/i,
    /restated verdict as void/i,
    /full reviewer turn/i,
    /current state/i,
  );
  expectRule(detail, /`exact` value is not true/i, /restated verdict as void/i);
});

// Usefulness: verifies the core and the closing-block detail name the copied task value field, its
// no-comparison values, and its restatement turn (issue #1914).
test("the instructions name the copied task value field", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const detail = await readFile(join(referenceSectionsDir, "closing-block.md"), "utf8");
  for (const text of [core, detail]) {
    expectRule(text, /reportCopiedTaskLabels/, /init task/i);
    expectRule(text, /copied result/i, /report record/i);
  }
  expectRule(core, /copied result/i, /report record/i);
  expectRule(core, /holds no response text/i);
  expectRule(detail, /no comparison value/i, /none/i);
  expectRule(detail, /heuristic/i);
});

// Usefulness: verifies #1171 — the reference doc and the headless prompt state the same `open` rule
// for a refused tool-cache cleanup and for output under a reviewer-chosen path, so a headless run does
// not keep a default-cache cleanup in `open` and the cache exception does not cover reviewer output.
test("the instructions and the headless prompt share the tool-cache open rule", async () => {
  const { instructions, prompt } = await readParentTexts();
  for (const [name, text] of Object.entries({ instructions, prompt })) {
    const flat = text.replaceAll("`", "");
    expect(flat, name).toContain(
      "A refused cleanup of a tool cache in its default location is not a finding.",
    );
    expect(flat, name).toContain(
      "A cache entry that existed before the turn is not a finding either.",
    );
    expect(flat, name).toContain("Do not carry either into open.");
    expect(flat, name).toContain(
      "Output under a path that the reviewer chose, such as its temporary directory or the scratch folder, stays turn output.",
    );
    expect(flat, name).toContain("A refused cleanup of that output");
    expect(flat, name).toContain("still goes into open.");
  }
});

// Usefulness: verifies the interactive instructions and headless prompt share the repeated-reject
// rule and its ceiling (issues #1194, #2712). A parent in either path restates the blocker bar or
// asks the maintainer after two rejects of one class. It never narrows the bar for a guard or a
// normal-use regression. The core file is read alone, so the work-first and review-first condition
// heads the bound rule there (issue #2544).
test("the instructions and the headless prompt share the repeated-reject rule", async () => {
  const { instructions, prompt } = await readParentTexts();
  for (const [name, text] of Object.entries({ instructions, prompt })) {
    const flat = text.replaceAll("`", "");
    expect(flat, name).toContain(
      "After two rejects in a row for the same finding class, restate the blocker bar in the next reviewer prompt, or ask the maintainer.",
    );
    expect(flat, name).toContain(
      "Never narrow the bar for a weakened existing guard or a regression on an input in normal use.",
    );
  }
  const rule =
    "After a first valid reject of one class, tell the worker to list every instance of the class from a repository search and to close all of them in one turn. If the class has no fixed bound, state its bound in one sentence (what counts, what does not, and why) in that worker prompt, give the same sentence in the next reviewer prompt, and have each worker report before that review repeat it in conclusion. The bound never leaves out an acceptance item, a weakened guard, a regression on an input in normal use, or a false statement in the change.";
  expect(prompt.replaceAll("`", "")).toContain(rule);
  const core = (await readFile(instructionsPath, "utf8")).replaceAll("`", "");
  expect(core.split(/\r?\n\r?\n/)).toContain(
    `The rest of this paragraph applies to work-first and review-first only. ${rule}`,
  );
  const ceiling =
    "Except for those four items, the bound is never wider than the task, its acceptance, and its constraints. When a finding needs a wider bound, record it in deferred, or ask the maintainer. Before you state a bound or change a rule of the task, compare the text with the original task text.";
  expect(prompt.replaceAll("`", "")).toContain(ceiling);
  const paragraphs = core.split(/\r?\n\r?\n/);
  const boundParagraph = `The rest of this paragraph applies to work-first and review-first only. ${rule}`;
  const ceilingParagraph = `This paragraph applies to work-first and review-first only. ${ceiling}`;
  expect(paragraphs[paragraphs.indexOf(boundParagraph) + 1]).toBe(ceilingParagraph);
});

// Usefulness: verifies the reviewer rule and both parent copies state the same classification bar.
// Each keeps the adversarial-scope exception in its text (issue #1194).
test("every copy of the constructed-input bar states the same classification and exception", async () => {
  // The core file is read alone: readInstructions appends the reference files, so one copy could
  // supply the sentence for another.
  const { prompt } = await readParentTexts();
  const texts = {
    reviewer: reviewerPrompt({ prompt: "check the fix" }),
    "docs/orchestrator-instructions.md": await readFile(instructionsPath, "utf8"),
    prompt,
  };
  for (const [name, text] of Object.entries(texts)) {
    const flat = text.replaceAll("`", "").replace(/\s+/g, " ");
    expect(flat, name).toContain(
      "failure scenario must be an input that the task or its constraints can meet in normal use.",
    );
    expect(flat, name).toContain(
      "A deliberately constructed input that only defeats a heuristic goes in Notes, not in Blockers, unless the task states adversarial inputs as in scope.",
    );
  }
});

// Usefulness: verifies the core names each reference section with the condition that makes the
// parent read it (#1061). A section that the core never names is never read, so its rules would
// silently drop out of a run. The check also rejects a link whose target does not exist.
test("the core names every reference section and when to read it", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const listing = core.slice(core.indexOf("## Reference sections"));
  const entries = listing.split("\n- [").slice(1);
  for (const name of await referenceSectionNames()) {
    const entry = entries.find((part) => part.includes(`(orchestrator/${name})`));
    expect(entry, `${name} is not named in the Reference sections list`).toBeDefined();
    expect(entry.replace(/\s+/g, " "), `${name} has no condition`).toMatch(
      /read it .*\b(when|before)\b/,
    );
  }
  const runtimeEntry = entries
    .find((part) => part.includes("(orchestrator/runtime-advisory-fields.md)"))
    .replace(/\s+/g, " ");
  expectRule(runtimeEntry, /before you prepare a new run/i, /another waits for review/i);
  expectRule(runtimeEntry, /before any reviewer dispatch/i, /dependency setup has not finished/i);
  const targetEntry = entries
    .find((part) => part.includes("(orchestrator/target-outside-git.md)"))
    .replace(/\s+/g, " ");
  expect(targetEntry).toMatch(
    /read it before init when the task names a file in a directory that must stay outside Git\. Read it again before the copy-back after `finish`\./,
  );
  for (const [, target] of core.matchAll(/\]\((orchestrator\/[^)#]+)\)/g)) {
    await expect(readFile(join(dirname(instructionsPath), target), "utf8")).resolves.toBeTruthy();
  }
});

// Usefulness: verifies each reference section links back to the core and every relative link in
// it resolves, so the split files stay reachable from one another and from the core (#1061).
test("each reference section links back to the core and its relative links resolve", async () => {
  for (const name of await referenceSectionNames()) {
    const text = await readFile(join(referenceSectionsDir, name), "utf8");
    expect(text, name).toContain("](../orchestrator-instructions.md)");
    for (const [, target] of text.matchAll(/\]\(((?:\.\.?\/|[a-z-]+\.md)[^)#]*)\)/g)) {
      await expect(
        readFile(join(referenceSectionsDir, target), "utf8"),
        `${name} -> ${target}`,
      ).resolves.toBeTruthy();
    }
  }
});

// Usefulness: verifies the read trigger for `shellDenied` covers a worker envelope as well as a
// reviewer envelope, and fixes the timing as before the next dispatch (#1061 review). A refused
// worker command makes its reported checks unreliable, so a parent that reads the rule only after a
// reviewer envelope would dispatch the reviewer on the strength of an unrun check.
test("the core tells the parent to read the shellDenied rule after any worker or reviewer envelope", async () => {
  const core = await readFile(instructionsPath, "utf8");
  const listing = core.slice(core.indexOf("## Reference sections"));
  const entry = listing
    .split("\n- [")
    .find((part) => part.includes("(orchestrator/reviewer-evidence.md)"))
    .replace(/\s+/g, " ");
  expectRule(entry, /worker or reviewer envelope[^.]*`shellDenied`/i, /before the next dispatch/i);
  const section = await readFile(join(referenceSectionsDir, "reviewer-evidence.md"), "utf8");
  expectRule(
    section.replace(/\s+/g, " "),
    /worker or reviewer envelope[^.]*`shellDenied`/i,
    /before the next dispatch/i,
  );
});

// Usefulness: verifies the shared-artifact rule covers a sequential identifier that two concurrent runs can both take, such as an ADR number (#1176).
// The parent reserves a number per run before dispatch and names the index-row conflict under `open`.
// The existing tracking-issue test does not reach this rule.
// The rule also covers a changelog release version in a concurrent run (#1835).
test("the shared-artifact rule covers a sequential identifier that concurrent runs can both take", async () => {
  const section = (
    await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8")
  ).replace(/\s+/g, " ");
  expectRule(section, /sequentially numbered artifact/i, /ADR/, /migration/i, /more than one run/i);
  expectRule(section, /reserve a distinct number for each run/i, /worker prompt/i);
  expectRule(section, /not foreseen/i, /parent assigns the number/i, /before the worker creates/i);
  expectRule(
    section,
    /worker reports the number/i,
    /other active runs/i,
    /before the reviewer turn/i,
  );
  expectRule(section, /index row/i, /conflict at merge/i);
  expectRule(section, /finish summary/i, /`open`/);
  // The changelog release version is the same kind of identifier (#1835).
  expectRule(section, /changelog release version/i, /sequential identifier/i);
  expectRule(section, /changelog entry/i, /reserve the version/i, /worker prompt/i);
  expectRule(section, /existing unreleased heading/i);
  expectRule(section, /open issues/i, /reserved numbers/i, /count/i);
  expectRule(section, /issue-reserved ADR number/i, /--skip-adr <n>/);
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expectRule(core, /sequential identifier/i, /ADR number/);
  expect(core).toContain("](orchestrator/shared-tracking-artifacts.md)");
});

/** The Markdown headings outside fenced code, with the line index and level. */
function markdownHeadings(lines) {
  const headings = [];
  let fence = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    const atx = /^(#{1,2})[ \t]+\S/.exec(line);
    if (atx) {
      headings.push({ index, level: atx[1].length });
      continue;
    }
    const underline = /^[ \t]*([=-])\1*[ \t]*$/.exec(lines[index + 1] ?? "");
    const isText = /^[ \t]*\S/.test(line) && !/^[ \t]*(?:[-*+]\s|\d+\.\s|#|>)/.test(line);
    if (underline && isText) {
      headings.push({ index, level: underline[1] === "=" ? 1 : 2 });
    }
  }
  return headings;
}

// Usefulness: verifies the shared-artifact section states the concurrent body edit lock and its limit (#2185).
test("the shared-artifact rule covers concurrent edits of one issue body", async () => {
  const text = await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8");
  const lines = text.split("\n");
  const headings = markdownHeadings(lines);
  const target = headings.find(
    (heading) =>
      heading.level === 2 &&
      /^## Concurrent edits of one issue body[ \t]*$/.test(lines[heading.index]),
  );
  expect(target, "the shared tracking file has no concurrent body edit section").toBeDefined();
  const next = headings.find(
    (heading) => heading.index > target.index && heading.level <= target.level,
  );
  const section = lines.slice(target.index, next?.index).join(" ").replace(/\s+/g, " ");
  expectRule(section, /two workers of concurrent runs/i, /same issue/i);
  expectRule(section, /body-lock for each read, replace, or append call/i, /shared issue body/i);
  expectRule(section, /machine-wide exclusive lock/i, /repository and number/i);
  expectRule(section, /loops of a batch on this machine share the same lock/i);
  expectRule(section, /`--replace` refuses when the live body differs from the first file/i);
  expectRule(
    section,
    /exits 0 without writing/i,
    /live body and edited file both equal the first file/i,
  );
  expectRule(section, /refusal tells the worker to read the body again/i);
  expectRule(section, /first read file unchanged/i, /copy outside the repository/i);
  expectRule(section, /read form/i, /worker prompt/i);
  expectRule(section, /--read <file>/i, /live body as UTF-8/i);
  expectRule(section, /replace form/i, /--replace <first file> <edited file>/i);
  expectRule(section, /append form/i, /--append-file <path>/i);
  expectRule(section, /change only the target lines/i, /edited file/i);
  expectRule(section, /printed lines/i, /after the command/i);
  expectRule(section, /line outside the target/i, /new replace call/i);
  expectRule(section, /prints the changed lines in body-diff format/i, /--body-file/i);
  expectRule(section, /nonzero exit/i, /not confirmed/i);
  expectRule(section, /worker prompt/i, /Node binary and CLI script/i);
  expect(section).not.toContain("agent-loop body-lock --repo");
  expectRule(section, /read-write-read rule/i, /cannot render/i);
  expectRule(section, /failed-read rule/i, /byte counts/i, /restore steps/i);
  expectRule(section, /only writers on the same machine/i, /removes the race only between them/i);
  expectRule(section, /person editing the body/i, /another host/i);
  const core = await readFile(instructionsPath, "utf8");
  expectRule(section, /restores? any item/i, /first read/i, /re-read/i);
  expectRule(section, /every loop of a batch/i, /except a no-shell worker/i);
  expectRule(section, /no-shell worker/i, /takes no body lock/i);
  expectRule(section, /no-shell worker/i, /concurrent writer can still drop a line/i);
  expectRule(
    section,
    /re-read the same way as the first read/i,
    /nonzero exit status/i,
    /0-byte re-read file/i,
  );
  expectRule(section, /re-read the same way as the first read/i);
  expectRule(section, /nonzero exit status/i, /0-byte re-read file/i, /failed re-read/i);
  expectRule(section, /failed re-read/i, /restore nothing/i, /write nothing more/i, /report/i);
  expect(section).toContain(
    "A restore runs only after a valid re-read, and it re-adds only items the first read held that it lacks.",
  );
  const listing = core.slice(
    core.indexOf("## Reference sections"),
    core.indexOf("## Several runs"),
  );
  const entry = listing
    .split("\n- [")
    .find((part) => part.includes("(orchestrator/shared-tracking-artifacts.md)"))
    .replace(/\s+/g, " ");
  expect(entry).toMatch(
    /concurrent runs can edit one issue body\. Read it when a run can create a shared tracking issue or take a sequential identifier such as an ADR number\. In each of these cases, put its body-lock rule in each worker prompt\./,
  );
  const runsAtOnce = core
    .slice(core.indexOf("## Several runs"))
    .replace(/\s+/g, " ")
    .split("## Loop policy")[0];
  expectRule(
    runsAtOnce,
    /two worker prompts of concurrent runs can edit one issue body, put the body-lock rule/i,
  );
  expectRule(runsAtOnce, /keep the restore/i, /only same-machine writers/i);
  expectRule(runsAtOnce, /read form/i, /replace form/i, /append form/i);
  expectRule(runsAtOnce, /`--replace` refuses when the live body differs from the first file/i);
});

/** Sentences of at least 30 characters, with code spans and whitespace flattened. */
function flatSentences(text) {
  return text
    .replaceAll("`", "")
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.:;?]) (?=[A-Z"])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 30);
}

/** Every run of five consecutive words of a sentence, lower-cased. */
function fiveWordRuns(sentence) {
  const words = sentence.toLowerCase().split(" ");
  return Array.from({ length: Math.max(0, words.length - 4) }, (_, i) =>
    words.slice(i, i + 5).join(" "),
  );
}

/**
 * Reference-file sentences that the headless prompt also states and that sat in a reference file
 * before any move. Each entry is a file name and the start of the sentence. Add an entry only for
 * a sentence that was in a reference file before the move, and say why it qualifies. The entries
 * below qualify because the prompt states them and their core wording differed. The added
 * entries are present in their reference files on origin/main; the list marker is removed before
 * the comparison, so a sentence that starts a list item matches. A sentence that moves out of the
 * core goes into MOVED_SHARED_SENTENCES with the field or case of its core trigger.
 */
const SHARED_SENTENCES_THAT_LIVE_IN_REFERENCE_FILES = [
  ["reviewer-evidence.md", "The --require-ci finish gate re-reads GitHub"],
  ["runtime-advisory-fields.md", "It is advisory: the store is shared"],
  ["reviewer-sandbox.md", "A refused cleanup of a tool cache in its default location"],
  ["waiting-for-checks.md", "The --all wait holds a pass while"],
  ["waiting-for-checks.md", "A PR head or base branch that moves during the reads"],
  ["waiting-for-checks.md", "A failing check still settles the wait"],
  ["waiting-for-checks.md", "The hold covers no workflow that runs only on push"],
  ["reviewer-evidence.md", "It reads the checks itself when the supplied status is unresolved"],
  ["waiting-for-checks.md", "The gate refuses a finish while a required check is pending"],
  ["finish-output.md", "Name a durable path for a kept artifact"],
  ["finish-output.md", "Never name a path under the directory"],
  ["runtime-advisory-fields.md", "A reviewer Notes line never makes an entry safe to delete"],
  ["out-of-tree-change.md", "An accept is the reviewer report on the out-of-tree state"],
  ["out-of-tree-change.md", "The runtime mutation check does not see a write to that system"],
  [
    "out-of-tree-change.md",
    "Name the out-of-tree system and its read-only limits in the reviewer prompt",
  ],
];

/**
 * Sentences moved out of the core that the headless prompt also states.
 * Each entry is the reference file, its section heading, the sentence start, and the field or case of its core trigger.
 */
const MOVED_SHARED_SENTENCES = [
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "A failed or canceled worker turn carries the field too",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "A core.worktree change in the linked work tree's own file",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "It does not prove the turn made the change",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "The absent field then does not prove that no change happened",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChangedInTurn",
    "A failed or canceled worker turn carries the field too",
    "mainWorkTreeChangedInTurn",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "The dependency setup is the one that the repository",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "A changed dependency file that no test setup reads",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "Never install outside the work tree",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "A failed worker turn carries the field too",
    "lockfileChanged",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "It holds while a github-actions check suite on the head is not completed",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "It also holds while the head has no github-actions suite",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "A dependent job of that workflow then needs no --expect",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "The suite read is pinned to the head SHA, like the check-run and status reads",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "Only a github-actions suite holds the pass, so a suite of another app never holds it",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "What an --all wait holds for",
    "That workflow never holds the pass, whatever its branches or paths filters say",
    "wait-checks --all",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "A worker envelope carries mainWorkTreeChanged only when the turn changed the main work tree of a linked run",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChangedInTurn",
    "An edit that the turn restores before it ends appears as mainWorkTreeChangedInTurn",
    "mainWorkTreeChangedInTurn",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "For a fast-forward to the remote default branch, report mainWorkTreeFastForward under open in the finish summary with no stop",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "A turn that changed none carries no field",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "A turn that changed none carries no field",
    "sharedGitChanged",
  ],
  [
    "waiting-for-checks.md",
    "Commands",
    "The wait does not pass until each named check has a check run on head",
    "wait-checks --all",
  ],
  [
    "waiting-for-checks.md",
    "Repeat and stop",
    "Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait",
    "--require-ci",
  ],
  [
    "waiting-for-checks.md",
    "Repeat and stop",
    "The target head is the latest worker result head, or the reviewed head before any worker turn",
    "--require-ci",
  ],
  [
    "waiting-for-checks.md",
    "Repeat and stop",
    "When the timeout holds with no pending check entry, name the timed-out wait in notDone",
    "--require-ci",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "Report it in the finish summary under open.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "It names every other local (shared) config key that the turn added, changed, or removed, including user.*, commit.gpgsign, gpg.*, and includeIf.*.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "Two keys that differ only in that userinfo stay two entries with the same redacted name.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "A watched key in the main work tree's worktree config names only that key.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "The field reports a change observed between the two reads.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "A sharedGitChanged entry for core.bare, core.worktree, or an identity or signing key needs action before the next dispatch.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "Dispatch a worker to read that key in the shared config and report its current state.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "From that report, name the turn whose report says it changed it and ask the user whether to restore it.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "Dispatch a worker to restore the key only after the user approves.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "sharedGitChanged",
    "Concurrent runs whose turns overlap the change all name it, so compare their overlapping turns before you name the run that made the change.",
    "sharedGitChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "The mainWorkTreeChanged field names dirty, untracked, unignored, and committed paths relative to that work tree, at most 20, and never content.",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "A failed or canceled worker turn carries mainWorkTreeChanged too, and a turn that changed none carries no field.",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "An absent path does not prove that no in-window edit happened.",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "A file created and removed before an in-window read sees it stays unseen.",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChanged",
    "The mainWorkTreeChanged field reports a change observed between two reads, and the user or another process can cause it.",
    "mainWorkTreeChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeChangedInTurn",
    "Report it under open in the finish summary.",
    "mainWorkTreeChangedInTurn",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "The mainWorkTreeFastForward field names the old and new head SHAs, and never content.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "The range covers every commit and each merge against its first parent.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "An unavailable hash is comparable only for an accounted-for deletion.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "A dirty submodule and any other entry with no content hash keep mainWorkTreeChanged and name that path.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "The field also requires the same checked-out branch and an ancestor old head.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "The new head must equal the remote-tracking ref of the default branch read after the turn.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "A failed or timed-out range read keeps the endpoint path report and reports no fast-forward.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "The user, a git pull, or another process can cause the fast-forward, and the report does not prove who moved the head.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "mainWorkTreeFastForward",
    "A detached head, a branch switch, a reset to an older commit, and a non-fast-forward move keep the field.",
    "mainWorkTreeFastForward",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "The field names the lockfiles by path only, and a non-Node dependency file by its root-relative path.",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "A dependency file whose read fails before or after the turn counts as changed.",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "When the runtime cannot read the work tree root, the field names every lockfile.",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "When the field appears, run only the dependency setup, such as the Node lockfile install, before the next reviewer dispatch.",
    "lockfileChanged",
  ],
  [
    "runtime-advisory-fields.md",
    "lockfileChanged",
    "For a non-Node file, run only the setup that its toolchain documents for those tests in the work tree before the next reviewer dispatch.",
    "lockfileChanged",
  ],
];

// Usefulness: verifies a sentence that the headless prompt shares with the instructions stays in the
// core file (#1257). The parity tests read the core and the reference files as one text, so a shared
// rule that moves into a reference file still passes them. This test reads the core file alone and
// derives the shared set from the rendered prompt, so no sentence is chosen by hand. A reference
// sentence counts as shared when the prompt states it whole or when 90% of its five-word runs occur in
// the prompt, which also catches a rule that the prompt words differently.
test("a sentence that the headless prompt shares with the instructions is in the core file", async () => {
  const base = { task: "Implement feature X", maxSteps: 10 };
  const variants = [
    base,
    { ...base, requireAccept: true },
    { ...base, pr: 42 },
    { ...base, pr: 42, requireCi: 42 },
    { ...base, requireCi: 42, orchestratorKind: "claude", reviewerKind: "codex" },
    { ...base, compareHead: 42 },
    { ...base, testCmd: true },
    { ...base, reviewerSandbox: "workspace-write" },
    { ...base, mode: "review-only" },
    { ...base, continued: true },
    { ...base, continued: true, gateRestored: true },
  ];
  const promptSentences = new Set();
  const promptRuns = new Set();
  const renderedPrompts = [
    // With the rules that the wait command returns, so a moved rule stays under the parity check.
    ...variants.map((variant) => withEveryOutcome(initialPrompt(variant))),
    conditionalResultPrompt(),
  ];
  for (const rendered of renderedPrompts) {
    for (const sentence of flatSentences(rendered)) promptSentences.add(sentence);
    for (const run of fiveWordRuns(flatSentences(rendered).join(" "))) promptRuns.add(run);
  }
  const core = await readFile(instructionsPath, "utf8");
  const coreSentences = new Set(flatSentences(core));
  const misplaced = [];
  const matched = new Set();
  const movedMatched = new Set();
  const sectionsOf = (text) => {
    const sections = [];
    let heading = null;
    let lines = [];
    const flush = () => {
      if (heading !== null) sections.push({ heading, body: lines.join("\n") });
    };
    for (const line of text.split(/\r?\n/)) {
      const title = /^#\s+(.+)$/.exec(line);
      if (title) {
        flush();
        heading = title[1].replace(/`/g, "").trim();
        lines = [];
        continue;
      }
      const match = /^##\s+(.+)$/.exec(line);
      if (match) {
        flush();
        heading = match[1].replace(/`/g, "").trim();
        lines = [];
      } else if (heading !== null) {
        lines.push(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""));
      }
    }
    flush();
    return sections;
  };
  for (const name of await referenceSectionNames()) {
    const text = await readFile(join(referenceSectionsDir, name), "utf8");
    for (const section of sectionsOf(text)) {
      for (const sentence of flatSentences(section.body)) {
        if (coreSentences.has(sentence)) continue;
        const runs = fiveWordRuns(sentence);
        const shared =
          promptSentences.has(sentence) ||
          (runs.length >= 3 &&
            runs.filter((run) => promptRuns.has(run)).length / runs.length >= 0.9);
        if (!shared) continue;
        const allowed = SHARED_SENTENCES_THAT_LIVE_IN_REFERENCE_FILES.findIndex(
          ([file, start]) => file === name && sentence.startsWith(start),
        );
        if (allowed >= 0) {
          matched.add(allowed);
          continue;
        }
        const moved = MOVED_SHARED_SENTENCES.findIndex(
          ([file, heading, start]) =>
            file === name && heading === section.heading && sentence.startsWith(start),
        );
        if (moved >= 0) movedMatched.add(moved);
        else misplaced.push(`${name} [${section.heading}]: ${sentence}`);
      }
    }
  }
  expect(misplaced, "shared sentences that only a reference file holds").toEqual([]);
  expect(
    SHARED_SENTENCES_THAT_LIVE_IN_REFERENCE_FILES.filter((_, index) => !matched.has(index)),
    "allowlist entries that match no reference sentence",
  ).toEqual([]);
  expect(
    MOVED_SHARED_SENTENCES.filter((_, index) => !movedMatched.has(index)),
    "moved sentence entries that match no reference sentence in their section",
  ).toEqual([]);
  const listing = core.slice(core.indexOf("## Reference sections"));
  for (const [file, heading, , field] of MOVED_SHARED_SENTENCES) {
    const entry = listing.split("\n- [").find((part) => part.includes(`(orchestrator/${file})`));
    expect(entry, `${file} has no Reference sections entry`).toBeDefined();
    expect(entry, `${file} trigger does not name ${field}`).toContain(field);
    expect(heading.length, `${file} entry needs a section heading`).toBeGreaterThan(0);
  }
});

// Usefulness: acceptance (#2185) — the body-lock reference states the wait bound rule, so a
// reader never treats --wait as an exact maximum or expects the command after a timeout.
test("the body-lock reference states the wait bound rule", async () => {
  const text = (await readFile(join(docsRoot, "docs/reference/body-lock.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  expectRule(text, /no attempt starts at or after the bound/i);
  expectRule(text, /one attempt in progress can finish past it/i);
  expectRule(text, /command never runs after a timeout/i);
  expect(text).not.toMatch(/longest wait/i);
});

// Usefulness: issue #2276 — the body-lock reference requires the same check on the re-read as on
// the first read, so a failed or empty re-read stops the edit instead of re-adding every item.
test("the body-lock reference requires a valid re-read before a restore", async () => {
  const text = (await readFile(join(docsRoot, "docs/reference/body-lock.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  expect(text).toContain("The body edit checks the re-read the same way as the first read.");
  expect(text).toContain("A nonzero exit status or a 0-byte re-read file is a failed re-read.");
  expectRule(text, /failed re-read/i, /restore nothing/i, /write nothing more/i, /report/i);
  expect(text).toContain(
    "A restore runs only after a valid re-read, and it re-adds only items the first read held that it lacks.",
  );
});

// Usefulness: acceptance #2280 — the body-lock reference names the append mode for an append-only
// edit, so a reader finds the CLI path instead of a hand-written restore.
test("the body-lock reference names the append mode", async () => {
  const text = (await readFile(join(docsRoot, "docs/reference/body-lock.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  expectRule(text, /append mode/i, /--append <line>/i, /--append-file <path>/i);
  expectRule(text, /holds shell characters/i, /backticks or a dollar sign/i);
  // Issue #2540: the separator rule, its refusals, and its re-read limits.
  expectRule(text, /empty row/i, /separator/i);
  expectRule(text, /written only with/i, /next non-empty row/i);
  expectRule(text, /no second blank line/i);
  expectRule(text, /two empty rows in a row/i, /empty row at the end/i, /only empty rows/i);
  expectRule(text, /every non-empty row present/i, /writes nothing/i);
  expectRule(text, /re-read check/i, /non-empty appended rows/i);
  expectRule(text, /may leave out its separator/i);
  expectRule(text, /can be either one/i, /counts as a first-read line/i);
  expectRule(text, /appends? only the lines/i, /does not already hold/i);
  expectRule(text, /failed or empty re-read/i, /restores nothing/i, /writes nothing more/i);
  expectRule(text, /restores only the missing lines/i, /reports each one/i);
  expectRule(text, /not append-only/i, /fallback rule/i);
  expectRule(text, /read-write-read/i);
  expectRule(text, /restores any item/i, /first read/i, /re-read/i);
  expectRule(text, /cancel in a read, replace, or append call/i, /exits 130/i);
  expectRule(text, /lock release keeps the chosen result/i);
  expectRule(text, /write that already ran can stay/i);
});

// Usefulness: acceptance #2723 — the body-lock reference names the read and replace modes and limits.
test("the body-lock reference names the read and replace modes", async () => {
  const text = (await readFile(join(docsRoot, "docs/reference/body-lock.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  expect(text).toMatch(/read mode/i);
  expectRule(text, /--read <file>/i, /same lock/i);
  expectRule(text, /exact text as UTF-8/i, /no added line break/i);
  expectRule(text, /replaces an existing file/i, /shell redirect/i);
  expect(text).toMatch(/replace mode/i);
  expectRule(text, /--replace <first file> <edited file>/i, /same lock/i);
  expectRule(text, /first file and the edited file/i, /byte order mark/i);
  expectRule(text, /prints the changed lines/i, /body-diff/i, /--body-file/i);
  expectRule(text, /read-back/i, /writes nothing/i, /first body/i);
  expectRule(text, /cannot attribute the difference/i);
  expectRule(text, /failed diff print/i, /writes nothing/i);
  expectRule(text, /CRLF and final-line-break differences/i, /normalized replace compare/i);
  expectRule(text, /cannot tell such a change/i, /store change/i);
  expectRule(text, /writer with no lock can still race/i, /read and a write/i);
});

// Usefulness: acceptance #2280 — the shared-artifact section names the append form for an
// append-only edit, so a parent gives the worker the CLI path and keeps the script for other edits.
test("the shared-artifact rule names the append form", async () => {
  const text = await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8");
  const lines = text.split("\n");
  const headings = markdownHeadings(lines);
  const target = headings.find(
    (heading) =>
      heading.level === 2 &&
      /^## Concurrent edits of one issue body[ \t]*$/.test(lines[heading.index]),
  );
  expect(target, "the shared tracking file has no concurrent body edit section").toBeDefined();
  const next = headings.find(
    (heading) => heading.index > target.index && heading.level <= target.level,
  );
  const section = lines.slice(target.index, next?.index).join(" ").replace(/\s+/g, " ");
  expectRule(section, /append-only edit/i, /--append-file <path>/i, /--kind issue\|pr/i);
  expectRule(section, /shell can expand a line/i, /keeps shell characters unchanged/i);
  expectRule(section, /Write UTF-8 lines/i, /one line per row/i);
  // Issue #2540: the parent copy names the empty separator row.
  expectRule(section, /Write UTF-8 lines/i, /one empty row where a blank line goes/i);
  expectRule(section, /appends? only missing lines/i, /does not already hold/i);
  expectRule(section, /restores? a missing line/i, /CLI/i);
  expectRule(section, /non-append edit/i, /replace form/i);
  expectRule(section, /read-write-read rule/i, /restore/i);
});

// Usefulness: acceptance #2280 — the shared tracking reference keeps the append form and the restore rules.
test("the shared tracking reference names the append form for a body edit", async () => {
  const text = (
    await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8")
  ).replace(/\s+/g, " ");
  const start = text.indexOf("## Concurrent edits of one issue body");
  expect(start, "the shared tracking file has no body edit section").toBeGreaterThanOrEqual(0);
  const rule = text.slice(start, text.indexOf("## Sequential identifiers", start));
  expectRule(rule, /append-only edit/i, /append form/i);
  expectRule(rule, /appends? only missing lines/i, /restores? a missing line/i, /CLI/i);
  expectRule(rule, /non-append edit/i, /replace form/i);
  expectRule(rule, /read-write-read rule/i, /restore/i);
  expectRule(rule, /failed re-read/i, /restore nothing/i, /report/i);
  expect(rule).toContain(
    "A restore runs only after a valid re-read, and it re-adds only items the first read held that it lacks.",
  );
});

// Usefulness: issue #2335 — the shared tracking reference names body-diff for an edit that is not append-only.
test("the shared tracking reference names the body-diff command", async () => {
  const text = (
    await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8")
  ).replace(/\s+/g, " ");
  const start = text.indexOf("## Concurrent edits of one issue body");
  expect(
    start,
    "the shared tracking file has no concurrent body edit section",
  ).toBeGreaterThanOrEqual(0);
  const rule = text.slice(start, text.indexOf("## Sequential identifiers", start));
  expect(rule).toContain("body-diff");
  expect(rule).toContain("It prints the changed lines in body-diff format");
  expect(rule).toContain(
    "A restore runs only after a valid re-read, and it re-adds only items the first read held that it lacks.",
  );
});

// Usefulness: issue #2723 — the core instructions name the read, replace, and append forms for a body edit.
test("the core instructions name the read and replace forms", async () => {
  const text = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  const start = text.indexOf("When two worker prompts of concurrent runs");
  expect(start, "the core has no concurrent body edit rule").toBeGreaterThanOrEqual(0);
  const rule = text.slice(start, text.indexOf("## Loop policy", start));
  expect(rule).toMatch(/read form/i);
  expect(rule).toMatch(/replace form/i);
  expect(rule).toMatch(/append form/i);
  expect(rule).toMatch(/read-write-read path/i);
  expect(rule).toContain(
    "A restore runs only after a re-read that passed the check. It re-adds only the items that the first read held and that valid re-read lacks.",
  );
});

// Usefulness: verifies requirement "the shared-artifact rule compares the first read with the edited file, line endings included" (issue #2099): a byte count misses it.
test("the shared-artifact rule checks the edited body against the first read", async () => {
  const section = (
    await readFile(join(referenceSectionsDir, "shared-tracking-artifacts.md"), "utf8")
  ).replace(/\s+/g, " ");
  expectRule(section, /change only the target lines/i, /edited file/i);
  expectRule(section, /printed lines/i, /after the command/i);
  expectRule(section, /line outside the target/i, /read again/i, /new replace call/i);
  expectNoNegation(section, /first read file unchanged/i);
  expectNoNegation(section, /change only the target lines/i);
  expect(section).toContain("body-diff");
  expect(section).not.toContain("node -e");
});

// Usefulness: verifies #2088: the rendered headless prompt updates the PR title after a push, which the core doc test does not cover.
test("the headless prompt updates the PR title after a push", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, pr: 42 });
  expect(prompt).toContain("the worker updates the PR body and title in place.");
  expect(prompt).toContain(
    "Both describe the whole change of the pushed head against the base branch, for a reader who saw no earlier head.",
  );
});

// Usefulness: verifies acceptance #2422: the reviewer docs state that an incomplete body or title is
// a blocker, and that a missing minor detail goes in Notes. The core doc test does not reach them.
test("the reviewer docs state the PR body completeness check", async () => {
  const texts = [
    [
      "reviewer-evidence.md",
      await readFile(join(referenceSectionsDir, "reviewer-evidence.md"), "utf8"),
    ],
    ["role.md", await readFile(join(repoRoot, "docs/reference/role.md"), "utf8")],
  ];
  for (const [name, raw] of texts) {
    const text = raw.replace(/\s+/g, " ");
    expectRule(text, /leaves out the main change/i, /blocker/i);
    expectRule(text, /missing minor detail/i, /Notes/);
    expect(text, name).toContain("leaves out the main change");
  }
  expect(texts[0][1].replace(/\s+/g, " ")).toMatch(/wording or style finding/i);
});

// Usefulness: verifies the reviewer-sandbox reference states the write prohibition, so a reader
// never learns a literal `/tmp` path is allowed.
test("the reviewer-sandbox reference bars a literal system temporary path", async () => {
  const text = await readFile(join(referenceSectionsDir, "reviewer-sandbox.md"), "utf8");
  expectRule(
    text,
    /never write a literal path to the system temporary directory/i,
    /such as `\/tmp`/i,
  );
});

// Usefulness: verifies the instructions send a flaky required-check failure to one worker turn (#1303).
// The parent writes nothing to GitHub. It then waits again on the same head.
test("the instructions state the one-turn flaky-check procedure", async () => {
  const text = await readInstructions();
  expectRule(text, /one worker turn/i, /required check/i, /flaky/i);
  expectRule(text, /worker turn/i, /read the failure/i);
  // A read of the failure log needs a completed run, so the bounded wait comes first.
  expect(text.search(/worker turn must wait, with a bound/i)).toBeGreaterThan(-1);
  expect(text.search(/worker turn must wait, with a bound/i)).toBeLessThan(
    text.search(/worker turn must read the failure/i),
  );
  expectRule(text, /worker turn/i, /(?:decide|decides) whether the diff reaches/i);
  expectRule(text, /worker turn/i, /record/i, /flaky-test record/i, /target repository/i);
  // The record belongs to the target repository, so no agent-loops issue is a rule for every repository.
  expect(text, "the flaky-check section names no agent-loops issue").not.toMatch(/#1067/);
  expectRule(text, /repository has no/i, /record/i);
  // A rerun needs evidence that the failure matches a known flaky section, so a missing record reruns nothing.
  expectRule(text, /no section/i, /flaky-test record/i, /reruns nothing/i);
  expectRule(text, /no matching section/i, /reruns nothing/i);
  expectRule(text, /worker turn/i, /wait/i, /run completes/i, /bound/i);
  expectRule(text, /worker turn/i, /rerun/i, /only the failed jobs/i);
  expectRule(text, /run `?wait-checks`? again/i, /same head/i, /before the reviewer/i);
  expectRule(text, /never/i, /wait-checks/i, /rest of the run/i);
  expectRule(text, /parent/i, /never/i, /rerun/i);
});

// Usefulness: verifies the headless prompt sends a flaky required-check failure to one run_worker turn,
// because that orchestrator writes nothing to GitHub (#1303).
test("the headless prompt sends a flaky required-check failure to one worker turn", () => {
  for (const orchestratorKind of ["claude", "codex"]) {
    const prompt = withOutcome(
      initialPrompt({
        task: "Implement feature X",
        maxSteps: 10,
        pr: 42,
        requireCi: 42,
        orchestratorKind,
        reviewerKind: "claude",
        waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
      }),
      "failure",
    );
    expectRule(prompt, /required check can fail on a known flaky test/i);
    expect(prompt).toContain(
      "You write nothing to GitHub. So you cannot rerun a job. You dispatch one run_worker turn for it.",
    );
    expectRule(prompt, /waits, with a bound, until the run completes/i, /reads the failure/i);
    expect(prompt).toContain(
      "It records a known flaky recurrence in the flaky-test record of the target repository, for example its open issue for that test. It reruns only the failed jobs when a section of that record matches the failure.",
    );
    // The record belongs to the target repository, so no agent-loops issue is a rule for every repository.
    expect(prompt, "the headless prompt names no agent-loops issue").not.toMatch(/#1067/);
    expectRule(prompt, /repository has no/i, /record/i);
    // A rerun needs evidence that the failure matches a known flaky section, so a missing record reruns nothing.
    expectRule(prompt, /no section/i, /flaky-test record/i, /reruns nothing/i);
    expectRule(prompt, /no flaky-test record/i, /reruns nothing/i);
  }
});

// Usefulness: verifies the Completion section tells the parent to cancel its own wake-ups and
// timers that drive the runs and to check that none is still pending before it reports the runs
// complete (issue #2242). A removed rule lets a scheduled wake-up reopen the report after the runs
// end.
test("the Completion section cancels the parent's own wake-ups before it reports the runs complete", async () => {
  const text = await readFile(instructionsPath, "utf8");
  const start = text.indexOf("## Completion");
  expect(start, "no Completion section").toBeGreaterThanOrEqual(0);
  const stop = text.indexOf("\n## ", start + "## Completion".length);
  const completion = text.slice(start, stop === -1 ? undefined : stop);
  expectRule(
    completion,
    /before (?:the parent )?reports the runs complete/i,
    /it cancels every wake-up/i,
    /timer/i,
    /scheduled to drive them/i,
  );
  expectRule(completion, /checks? that none is still pending/i);
});

// Usefulness: verifies issue #2259: the instructions state that a failed or canceled worker turn
// carries `workTree`, because the parent routes the next turn and compares the PR head from that
// field. The core file is read on its own, so a lost sentence fails here.
test("instructions state that a failed or canceled worker turn carries workTree", async () => {
  const instructions = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expect(instructions).toContain("A failed or canceled worker turn carries `workTree` too.");
  expect(instructions).toContain(
    "A failed worker turn carries `pr` too; a canceled worker turn carries none.",
  );
});

// Usefulness: verifies issue #2543: the interactive parent rule for a quota stop stands alone in the
// dispatch error reply section.
test("the dispatch error replies state the parent action for a quota stop", async () => {
  const text = await readFile(
    join(referenceSectionsDir, "blockers-and-terminal-states.md"),
    "utf8",
  );
  const rule = text
    .split(/\r?\n(?=- )/)
    .find((bullet) => bullet.startsWith('- `"quotaExhausted": true`'))
    ?.split(/\r?\n\r?\n/)[0]
    .replace(/\s+/g, " ");
  expect(rule).toBeDefined();
  const abort = text
    .split(/\r?\n(?=- )/)
    .find((bullet) => bullet.includes("agent-loop role abort --cwd"))
    ?.replace(/\s+/g, " ");
  expectRule(abort, /Blocker other than a `quotaExhausted` stop, or `interrupted` lifecycle: call/);
  expectRule(rule, /CLI account has no quota left/i);
  expectRule(rule, /Do not send the turn again/i);
  expectRule(rule, /`mainWorkTreeChanged` stop comes first/i);
  expectRule(rule, /keep the run active/i, /edits in place/i);
  expectRule(
    rule,
    /worker/i,
    /`set-model`/,
    /fallback worker that the invocation names/i,
    /ask the user/i,
  );
  expectRule(rule, /reviewer/i, /stop and ask the user/i);
  expectRule(rule, /after a switch/i, /uncommitted edits/i, /next worker prompt says so/i);
});

// Usefulness: verifies issue #2543: each copy of the set-model signal list, the turn entry fields,
// and the error envelope field names quotaExhausted on its own, so a revert of one copy fails here.
test.each([
  [
    "the same-CLI command",
    "docs/orchestrator/blockers-and-terminal-states.md",
    "- Worker on the same CLI:",
    /latest worker turn with[^.]*`quotaExhausted`/,
  ],
  [
    "the other-CLI command",
    "docs/orchestrator/blockers-and-terminal-states.md",
    "- Worker on another CLI:",
    /latest worker turn[^.]*`quotaExhausted`/,
  ],
  [
    "the model change summary",
    "docs/orchestrator/starting-a-run.md",
    "- A model change covers",
    /worker after[^.]*`quotaExhausted`/,
  ],
  [
    "the CLI change sentence",
    "docs/reference/role.md",
    "- `set-model (",
    /changes the worker CLI when[^.]*`quotaExhausted: true`/,
  ],
  [
    "the ok-turn sentence",
    "docs/reference/role.md",
    "- `set-model (",
    /worker whose latest turn failed with[^.]*`quotaExhausted`/,
  ],
  [
    "the session sentence",
    "docs/reference/role.md",
    "- A model change on the same CLI",
    /latest turn has[^.]*`quotaExhausted`/,
  ],
  [
    "the run history entry sentence",
    "docs/orchestrator/run-history.md",
    "A turn that a quota stop ended",
    /holds `quotaExhausted: true`/,
  ],
  [
    "the turn entry field list",
    "docs/reference/role.md",
    "- Every run keeps a turn history",
    /each with[^.]*`quotaExhausted: true` after a quota stop/,
  ],
  [
    "the error envelope paragraph",
    "docs/reference/role.md",
    "An agy or OpenCode error envelope",
    /can carry `quotaExhausted: true`, when the CLI account has no quota left/,
  ],
])("%s names quotaExhausted", async (_name, path, start, rule) => {
  const line = (await readRepoFile(path))
    .split(/\r?\n/)
    .find((entry) => entry.trim().startsWith(start));
  expect(line).toMatch(rule);
});

// Usefulness: verifies issue #2543: both help sentences on the worker signals name quotaExhausted.
test.each([
  ["the CLI signal", /worker CLI on a latest[^.]*quotaExhausted[^.]*turn/],
  ["the session", /except a worker whose latest turn has[^.]*quotaExhausted/],
])("the help text names quotaExhausted for %s", async (_name, rule) => {
  expect((await readHelpText()).replace(/\s+/g, " ")).toMatch(rule);
});

// Usefulness: verifies issue #2543: the architecture reference names the two covered signals, the
// known gaps, that an absent field proves nothing, and which marks a quota event and another error
// do not get.
test("the architecture reference states the quota signals and gaps", async () => {
  const text = (await readRepoFile("docs/reference/architecture.md")).replace(/\s+/g, " ");
  expectRule(text, /agy/, /RESOURCE_EXHAUSTED/, /`retryable`/, /`quotaExhausted`/);
  expectRule(text, /OpenCode/, /provider\.quota/, /`quotaExhausted`/);
  expectRule(text, /Codex, Claude Code, and Copilot/, /known gap/i);
  expectRule(text, /absent `quotaExhausted`/i, /proves nothing/i);
  expectRule(text, /`provider\.quota` event/, /plain rate limit get no `transient`/);
  expectRule(text, /Any other error gets no `"connection"` mark/);
});

// Usefulness: verifies issue #2543: the usage reference states the headless quota line.
test("the usage reference states the headless quota line", async () => {
  const text = (await readRepoFile("docs/reference/usage.md")).replace(/\s+/g, " ");
  expectRule(text, /`quotaExhausted`/, /do not send the turn again/i, /abort/i);
});

// Usefulness: verifies requirement "each doc copy of the PR body scope defines a local probe" (issue
// #2539), per file, so that a revert of one copy fails.
test.each(["orchestrator-instructions.md", "orchestrator/reviewer-evidence.md"])(
  "%s defines a local probe after the PR body scope",
  async (name) => {
    const text = await readFile(join(dirname(instructionsPath), name), "utf8");
    expect(text.replace(/\s+/g, " ")).toContain(
      "local probe, or machine-specific path. A local probe is a throwaway script, repository, or input that is not committed. The body may list the result of a documented project command, such as the test, format, or lint command, that ran on the pushed head.",
    );
  },
);

// Usefulness: acceptance of #2754: the interactive parent states the same rule. The core file is read
// alone, because a parent reads it before the first dispatch. #2849: the core copy and the shared constant
// must not differ, which no prompt test reads.
test("the core instructions state the GitHub credential rule", async () => {
  const core = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ");
  expect(core).toContain(PARENT_CREDENTIAL_RULE);
  expect(core).toContain(githubCredentialRule);
});
