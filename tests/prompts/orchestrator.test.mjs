import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory for the tests that switch it on, so no test here
// starts a `git` process.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { reviewerPrompt } from "../../src/prompts/reviewer.mjs";
import {
  headlessWaitCount,
  initialPrompt,
  planModeRetryPrompt,
  refusalPrompt,
  repairPrompt,
  requiredCheckWait,
  resultPrompt,
  waitChecksCommand,
} from "../../src/prompts/orchestrator.mjs";
import { PARENT_CREDENTIAL_RULE } from "./orchestrator-helpers.mjs";
import { runLoop } from "../../src/runtime.mjs";
import { REQUIRED_SUMMARY_KEYS } from "../../src/contracts/orchestrator-action.mjs";
import { bodyLockCommandForms, REMOTE_WRITE_ACTIONS } from "../../src/prompts/rules.mjs";
import { withEveryOutcome, withOutcome } from "../wait-outcome-helpers.mjs";
import { workerPrompt } from "../../src/prompts/worker.mjs";
import { scripted } from "../agent-doubles.mjs";
import { removePath } from "../fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "../git-helpers.mjs";
import { prGateGh } from "../gh-doubles.mjs";
import {
  clauses,
  expectNoNegation,
  expectRule,
  expectReviewerGateRule,
  gatedPrompt,
  NETWORK_DENIAL,
  sentencesOf,
  unqualifiedDenials,
} from "./orchestrator-helpers.mjs";

// Usefulness: verifies initialPrompt states the role, the step budget, the task
// it completes, and the action format it answers with, so a headless turn runs
// the loop instead of answering prose (issue #328).
test("initialPrompt produces expected orchestrator prompt", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expectRule(prompt, /orchestrator/i, /automated/i, /\bagent/i, /\bloop\b/i);
  expectRule(prompt, /step budget/i, /\b10 steps\b/i);
  expect(prompt).toContain("Implement feature X");
  expect(prompt).toContain('{"action": "run_worker", "prompt": "<instructions for worker>"}');
});

// Usefulness: verifies requirement "the finish prompt lists every required summary key and names notes as optional" (issue #1273).
test("initialPrompt lists every required summary key and names notes as optional", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  const required = prompt.split("\n").find((line) => /requires non-empty strings/i.test(line));
  expect(required, "no line states the required summary keys").toBeDefined();
  for (const key of REQUIRED_SUMMARY_KEYS) expect(required).toContain(key);
  expect(required).not.toContain("notes");
  expectRule(prompt, /optional notes key/i, /reviewer Notes/i);
});

// Usefulness: verifies the headless prompt states the unknown-key refusal and its repair (issue
// #1021). The action object allows action, summary, and a boolean unresolvedCompare.
// The nested summary object allows only the six summary keys.
// A clause that swaps or merges the two allowlists fails.
// A bare keyword match does not catch that swap.
test("initialPrompt states the unknown-key finish refusal and its repair", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  const clauseWith = (term) => clauses(prompt).find((clause) => term.test(clause));

  const action = clauseWith(/\bfinish action object\b/i);
  expect(action, "no clause names the action object allowlist").toBeDefined();
  expect(action).toMatch(
    /\bonly\b[^.]*\baction\b[^.]*\bsummary\b[^.]*\bboolean unresolvedCompare\b/i,
  );
  expect(action).not.toMatch(/\bfive\b/i);

  const summary = clauseWith(/\bsummary object\b/i);
  expect(summary, "no clause names the summary object allowlist").toBeDefined();
  expect(summary).toMatch(/\bonly the six summary keys\b/i);
  expect(summary).not.toMatch(/\bunresolvedCompare\b/);

  expectRule(prompt, /\brefused\b/i, /\bany other key\b/i, /\beither object\b/i);
  expectRule(prompt, /\brefusal\b/i, /\bnames each unknown key\b/i);
  expectRule(prompt, /\bresend\b/i, /\bfinish\b/i, /\bonly\b/i, /\ballowed keys\b/i);
});

// Usefulness: verifies requirement "the headless prompt states the allowed keys of run_worker,
// run_reviewer, and abort" (#1034). Each action names its own keys, so a clause that gives abort a
// `prompt` or a dispatch a `reason` fails.
test("initialPrompt states the allowed keys of the dispatch and abort actions", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  const clauseWith = (term) => clauses(prompt).find((clause) => term.test(clause));

  const dispatch = clauseWith(/\brun_worker and run_reviewer actions allow only\b/i);
  expect(dispatch, "no clause names the dispatch allowlist").toBeDefined();
  expect(dispatch).toMatch(/\bonly\b[^.]*\baction\b[^.]*\bprompt\b/i);
  expect(dispatch).not.toMatch(/\breason\b/i);

  const abort = clauseWith(/\babort action allows only\b/i);
  expect(abort, "no clause names the abort allowlist").toBeDefined();
  expect(abort).toMatch(/\bonly\b[^.]*\baction\b[^.]*\breason\b/i);
  expect(abort).not.toMatch(/\bprompt\b/i);

  expectRule(prompt, /\brefused\b/i, /\bany other key\b/i, /\bnames each unknown key\b/i);
});

// Usefulness: verifies the headless prompt states the notes and deferred finish mapping (issue
// #214, issue #328). The mapping names the labels that the closing block requires.
// It keeps deferred items and records a resolved item in changed.
// It sends unaddressed notes to notes and needs a reviewer accept for a note change.
// It splits review-only findings between open and deferred.
test("initialPrompt states the notes and deferred finish mapping", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  // Every child turn closes with a report block, and the block requires
  // conclusion, why, and blockers while checks, notes, and deferred are optional.
  expectRule(prompt, /report record/i, /child turn/i);
  expectRule(prompt, /conclusion/i, /\bwhy\b/i, /\bblockers\b/i, /required/i);
  expectRule(prompt, /\bchecks\b/i, /\bnotes\b/i, /\bdeferred\b/i, /optional/i);
  // A deferred item is carried forward. It leaves the list when a later worker
  // turn reports it done and a later reviewer accept covers that state, and the
  // outcome is recorded in changed. The condition and the outcome are two clauses
  // of one mapping, so each is checked where the prompt states it.
  expectRule(prompt, /\bdeferred\b/i, /forward/i, /\bcarry\b/i);
  expectRule(prompt, /leaves the list[^.!?]{0,80}\bworker\b/i, /\baccept\b/i);
  expectRule(prompt, /\brecord[^.!?]{0,20}\bin changed\b/i);
  // The items still listed at finish go into deferred.
  expectRule(prompt, /\bitem[^.!?]{0,40}\bgo into deferred/i);
  // A reviewer note no later turn addressed goes into notes.
  expectRule(prompt, /note[^.!?]{0,40}\bgo into notes/i);
  // The note is not handed to the worker on its own. The negation stays with the
  // action, so "send" cannot stand in for "do not send".
  expectRule(prompt, /do not send[^.!?]{0,40}\bnote/i, /worker/i);
  // Acting on a note goes through the worker, and a further reviewer accept covers
  // the new state before finish.
  expectRule(
    prompt,
    /dispatch[^.!?]{0,40}\bworker/i,
    /note/i,
    /\baccept/i,
    /new state/i,
    /finish/i,
  );
  // In review-only mode, Blockers go into open and Notes go into notes.
  // Reviewer Deferred items go into deferred.
  // Deferred holds out-of-scope items in every mode.
  // Open holds unresolved in-scope findings.
  const reviewOnly = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    mode: "review-only",
  });
  expectRule(reviewOnly, /review-only[^.!?]{0,80}\bblockers/i, /go into open/i);
  expectRule(reviewOnly, /review-only[^.!?]{0,80}\bnotes/i, /go into notes/i);
  expectRule(reviewOnly, /reviewer[^.!?]{0,40}\bdeferred[^.!?]{0,40}\bgo into deferred/i);
  expectRule(reviewOnly, /\bdeferred\b/i, /out-of-scope/i, /every mode/i);
  expectRule(reviewOnly, /\bopen\b/i, /unresolved/i, /in-scope/i);
  for (const mode of ["work-first", "review-first", null]) {
    const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, mode });
    expectRule(prompt, /\bdeferred\b/i, /out-of-scope/i, /every mode/i);
    expectRule(prompt, /\bopen\b/i, /unresolved/i, /in-scope/i);
    expect(prompt, String(mode)).not.toContain("In review-only mode");
  }
});

// Usefulness: verifies #2720: only an unknown follow-up state adds the null-report rules. A
// review-only run dispatches no worker, so it gets the reviewer rule alone.
test.each([
  ["a plain run", {}, []],
  ["an unknown state", { unknownFollowUps: true }, ["worker", "reviewer"]],
  ["an unknown review-only state", { unknownFollowUps: true, mode: "review-only" }, ["reviewer"]],
])("initialPrompt holds the null-report rules of %s", (_name, inputs, roles) => {
  const prompt = initialPrompt({ task: "T", maxSteps: 10, ...inputs });

  expect(prompt.match(/(?<=A )\w+(?= result with `report: null` gets one)/g) ?? []).toEqual(roles);
});

// Usefulness: verifies the headless prompt tells the parent to carry a criterion that the
// reviewer could not check into deferred, without a further turn unless the task requires
// the check in this run, so the rule from the reviewer scope reaches the finish (issue #838).
test("initialPrompt carries an unverified criterion into deferred", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expectRule(prompt, /carry it into deferred/i, /not verified/i);
  expectRule(
    prompt,
    /do not dispatch another turn[^.!?]{0,60}\bcheck\b/i,
    /must pass in this run/i,
  );
});

// Usefulness: verifies the headless prompt states the read limit in every mode and orchestrator CLI.
test("initialPrompt states the read limit in every mode and orchestrator CLI", () => {
  const variants = [
    initialPrompt({ task: "T", maxSteps: 10 }),
    initialPrompt({ task: "T", maxSteps: 10, mode: "work-first" }),
    initialPrompt({ task: "T", maxSteps: 10, mode: "review-only" }),
    initialPrompt({ task: "T", maxSteps: 10, pr: 42, requireCi: 42 }),
    initialPrompt({ task: "T", maxSteps: 10, compareHead: 42 }),
    initialPrompt({ task: "T", maxSteps: 10, mode: "review-only", compareHead: 42 }),
    ...["claude", "codex", "agy", "opencode", "copilot", null].map((orchestratorKind) =>
      initialPrompt({ task: "T", maxSteps: 10, orchestratorKind }),
    ),
  ];
  for (const prompt of variants) {
    expectRule(
      prompt,
      /you read only/i,
      /issues/i,
      /pull request metadata/i,
      /commit messages/i,
      /closing issue links/i,
      /check status/i,
      /results that the runtime sends you/i,
    );
    expectRule(prompt, /take every other fact/i, /child reports/i);
    expectRule(prompt, /take one of these from them too/i, /shell cannot fetch/i);
    expectRule(prompt, /the runtime sends the init task/i, /each child conversation/i);
    expectRule(prompt, /child prompt holds only the decisions and facts that the task lacks/i);
    expect(prompt).not.toContain("testRun");
    expect(prompt).not.toContain("opening a log");
    expect(prompt).not.toContain("recorded delivery");
    expect(prompt).not.toContain("resumed turn");
    expect(prompt).not.toContain("full turn");
    expectRule(prompt, /read no source file/i, /diff/i, /test log/i, /child transcript/i);
  }
});

// Usefulness: verifies no rendered headless orchestrator prompt asks it to read code or a diff.
test("no headless orchestrator prompt variant asks the orchestrator to read a source file or a diff", () => {
  const changed = { role: "worker", status: "ok", response: "done" };
  const taskIssueChanged = { number: 1, repo: "github.com/owner/repo" };
  const variants = [
    initialPrompt({ task: "T", maxSteps: 10 }),
    initialPrompt({ task: "T", maxSteps: 10, mode: "review-only" }),
    initialPrompt({ task: "T", maxSteps: 10, pr: 42, requireCi: 42 }),
    initialPrompt({ task: "T", maxSteps: 10, compareHead: 42 }),
    initialPrompt({ task: "T", maxSteps: 10, mode: "review-only", compareHead: 42 }),
    ...["claude", "codex", "agy", "opencode", "copilot", null].map((orchestratorKind) =>
      initialPrompt({
        task: "T",
        maxSteps: 10,
        orchestratorKind,
        requireCi: 42,
        reviewerKind: "claude",
      }),
    ),
    ...["claude", "codex", "agy", "opencode", "copilot", null].map((orchestratorKind) =>
      resultPrompt({
        result: changed,
        stepsUsed: 1,
        maxSteps: 3,
        orchestratorKind,
        taskIssueChanged,
      }),
    ),
  ];
  for (const prompt of variants) {
    expect(prompt).not.toContain("git show <ref>:<path>");
    expect(prompt).not.toContain("For a file of a private repository, read it");
    expect(prompt).not.toContain(
      "When you dispatch the reviewer, name the guards and contracts that the change puts at risk",
    );
    expect(prompt).not.toMatch(
      /\byou\b[^.]{0,80}\bread(?!\s+(?:only|no)\b)[^.]{0,40}\b(?:source file|diff|test log|transcript)\b/i,
    );
  }
});

// Usefulness: verifies the taskIssueChanged rule matches what the orchestrator CLI can do.
test("the taskIssueChanged rule matches what the orchestrator CLI can do", () => {
  const changed = { role: "worker", status: "ok", response: "done" };
  const taskIssueChanged = { number: 1, repo: "github.com/owner/repo" };
  for (const orchestratorKind of ["claude", "agy", "opencode", "copilot"]) {
    const prompt = resultPrompt({
      result: changed,
      stepsUsed: 1,
      maxSteps: 3,
      orchestratorKind,
      taskIssueChanged,
    });
    expectRule(prompt, /taskIssueChanged/);
    expectRule(prompt, /before the reviewer turn/i, /read the live issue body yourself/i);
    expect(prompt, String(orchestratorKind)).not.toContain(
      "dispatch a child to read the live issue body",
    );
    expect(prompt, String(orchestratorKind)).not.toContain(
      "You cannot read the issue body yourself here",
    );
  }
  for (const orchestratorKind of ["codex", null]) {
    const prompt = resultPrompt({
      result: changed,
      stepsUsed: 1,
      maxSteps: 3,
      orchestratorKind,
      taskIssueChanged,
    });
    expectRule(prompt, /taskIssueChanged/);
    expectRule(
      prompt,
      /before the reviewer turn/i,
      /get the current requirements from the live issue/i,
    );
    expectRule(
      prompt,
      /dispatch a child to read the live issue body/i,
      /report the changed requirement/i,
    );
    expect(prompt, String(orchestratorKind)).not.toContain("read the live issue body yourself");
    expect(prompt, String(orchestratorKind)).toContain(
      "You cannot read the issue body yourself here",
    );
  }
});

// Usefulness: verifies the init task statement in each mode.
test("initialPrompt states the init task statement in each mode", () => {
  for (const mode of [null, "work-first", "review-first", "review-only"]) {
    const prompt = initialPrompt({ task: "T", maxSteps: 10, mode });
    expect(prompt).toContain(
      "The runtime sends the init task to each child conversation. So a child prompt holds only the decisions and facts that the task lacks.",
    );
    expect(prompt, String(mode)).not.toContain("recorded delivery");
    expect(prompt, String(mode)).not.toContain("A later turn in that conversation");
    expect(prompt, String(mode)).not.toContain("A resumed turn carries only a delta");
    expect(prompt, String(mode)).not.toContain("A full turn can resend");
    expect(prompt, String(mode)).not.toContain("conversation lacks");
  }
});

// Usefulness: verifies the parent compare line renders only when the runtime does not compare.
test("no first prompt both requires and forbids a parent PR head compare", () => {
  const kinds = [null, "claude", "codex", "copilot"];
  const modes = [null, "work-first", "review-first", "review-only"];
  const gates = [
    {},
    { continued: true },
    { continued: true, gateRestored: true },
    { requireCi: 42, reviewerKind: "claude" },
    { compareHead: 42 },
    { pr: 42, requireCi: 42, reviewerKind: "claude" },
    { continued: true, requireCi: 42, reviewerKind: "claude" },
    { pr: 42 },
    { declaredPrRule: true },
  ];
  const compareLine =
    "- Compare reviewed.head with the PR head before finish; for PR work, resolve the PR head from the run's PR number.";
  for (const mode of modes) {
    for (const orchestratorKind of kinds) {
      for (const gate of gates) {
        const prompt = initialPrompt({
          task: "T",
          maxSteps: 10,
          mode,
          orchestratorKind,
          ...gate,
        });
        const label = JSON.stringify({ mode, orchestratorKind, gate });
        const runtimeCompares = gate.requireCi != null || gate.compareHead != null;
        const hasLine = prompt.split("\n").includes(compareLine);
        expect(hasLine, label).toBe(!runtimeCompares);
        expect(prompt, label).not.toContain("unless this prompt or a result");
        if (runtimeCompares) {
          expect(prompt, label).toContain("You do not compare the PR head.");
        } else {
          expect(prompt, label).not.toContain("You do not compare the PR head.");
        }
      }
    }
  }
});

// Usefulness: verifies a reviewer-wait prompt tells the reviewer to read and report required checks.
test("a reviewer-wait prompt tells the reviewer to read and report required checks", () => {
  for (const orchestratorKind of ["codex", "copilot"]) {
    const prompt = initialPrompt({
      task: "T",
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind,
      reviewerKind: "claude",
    });
    expectRule(
      prompt,
      /before you dispatch the reviewer on a new pr head/i,
      /tell the reviewer to read and report the required checks/i,
    );
    expect(prompt).not.toContain("name the required checks in the reviewer prompt");
    expect(prompt).not.toContain("That turn reads and reports them");
  }
});

// Usefulness: verifies follow-up prompts do not repeat the read limit.
test("follow-up orchestrator prompts do not repeat the read limit", () => {
  const prompts = [
    resultPrompt({
      result: { role: "worker", status: "ok", response: "done" },
      stepsUsed: 1,
      maxSteps: 3,
    }),
    repairPrompt("bad action"),
    refusalPrompt("finish refused"),
    planModeRetryPrompt("aborted on plan mode"),
  ];
  for (const prompt of prompts) {
    expect(prompt).not.toContain("You read only issues");
    expect(prompt).not.toContain("You read no source file");
  }
});

// Usefulness: verifies the headless parent tells the reviewer to find guards and trace inputs.
test("initialPrompt states the reviewer-prompt guard and contract rule", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expect(prompt).toContain(
    "When you dispatch the reviewer, tell the reviewer to find the guards and contracts that the change puts at risk. Tell the reviewer to trace each changed input through them.",
  );
  // The negation stays with the action, so "restate" cannot stand in for "do not
  // restate".
  expectRule(prompt, /do not restate[^.!?]{0,40}spec/i, /pass condition/i);
});

// Usefulness: verifies every orchestrator kind renders the reviewer label order, Conclusion first and Verdict last (issue #1816).
test("every orchestrator kind states the reviewer label order", () => {
  const rule =
    "When you dispatch a reviewer turn, the prompt carries the tagged report record rule. The child ends with one record whose keys are `conclusion`, `why`, `blockers`, `checks`, `notes`, `deferred`, and `verdict` last.";
  for (const orchestratorKind of ["claude", "codex", "agy", "opencode", "copilot", "muse", null]) {
    const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, orchestratorKind });
    expect(prompt, String(orchestratorKind)).toContain(rule);
    expect(prompt.indexOf(`conclusion`), String(orchestratorKind)).toBeLessThan(
      prompt.indexOf(`verdict`),
    );
  }
});

// Usefulness: verifies requirement "The Claude orchestrator prompt states the plan-mode guard
// rule" (issue #1990), extended to OpenCode (issue #2758, ADR 0403). Both read-only turns run in
// plan mode. The rule keeps "never a reason to abort" with the returned JSON action that the
// runtime carries out. A prompt that states the rule for every kind fails the second loop.
test("a Claude or OpenCode orchestrator prompt states the plan-mode guard", () => {
  for (const orchestratorKind of ["claude", "opencode"]) {
    const prompt = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      orchestratorKind,
    });
    expect(prompt, orchestratorKind).toContain(
      "This turn runs in plan mode as a write guard only. Plan mode is never a reason to abort. You act by returning your JSON decision. The runtime carries out that action.",
    );
    expectRule(prompt, /do not write a plan file/i);
  }

  for (const orchestratorKind of ["codex", "agy", "copilot", "muse", null]) {
    const other = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      orchestratorKind,
    });
    expect(other, String(orchestratorKind)).not.toMatch(/plan mode/i);
  }
});

// The headless prompt also states that every child turn reports the line. The
// interactive instructions state that rule on `report.checks` instead, so this
// pattern guards the headless prompt only. The subject stays open (`every`,
// `each`) so a reword of the subject does not break the rule.
const EVERY_CHILD_TURN_CHECKS = /child turn[^.]*checks value/i;

// Usefulness: verifies the headless parent knows every child turn reports its
// commands, and that only the reviewer Checks line gates, so a reported worker
// Checks line never reads as an accept (issue #310).
test("initialPrompt states that only the reviewer Checks line gates", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expect(prompt).toMatch(EVERY_CHILD_TURN_CHECKS);
  expectReviewerGateRule(prompt);
});

// Usefulness: verifies the headless prompt names the parent's setup duty and the lockfile result carries its rules (#1457).
test("initialPrompt states the parent's dependency setup by toolchain", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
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
  expect(prompt).not.toContain("lockfileChanged");
  const lock = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      lockfileChanged: ["pnpm-lock.yaml"],
    },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(lock).toContain(
    "When the field appears, run only the dependency setup, such as the Node lockfile install, before the next reviewer dispatch.",
  );
  expect(lock).toContain(
    "The dependency setup is the one that the repository documents for the tests in the work tree.",
  );
  expect(lock).toContain(
    "lockfileChanged also covers a non-Node dependency file at any depth, such as a requirements file in a subdirectory.",
  );
  expect(lock).toContain(
    "For a non-Node file, run only the setup that its toolchain documents for those tests in the work tree before the next reviewer dispatch.",
  );
  expect(lock).toContain(
    "It redacts each path like the other path fields, names at most 20 paths, and keeps a fixed root lockfile name byte-identical.",
  );
  expect(lock).toContain(
    "A changed dependency file that no test setup reads needs no action: record that judgment under open.",
  );
  expect(lock).toContain("Never install outside the work tree.");
});

// Usefulness: verifies the headless prompt names the machine-readable marker the
// parent sets when it records an unresolved PR-head compare, and shows it inside
// the finish action object, so the runtime can turn it into a distinct
// unresolved-compare event (issue #266, issue #328).
test("initialPrompt names the unresolvedCompare marker", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expectRule(prompt, /add[^.!?]{0,40}unresolvedCompare[^.!?]{0,20}\btrue\b/i, /finish/i);
  expect(prompt).toMatch(
    /record an unresolved PR-head compare:[\s\S]{0,500}For an unresolved compare, set the marker there:/,
  );
  expect(prompt).toContain(
    '{"action": "finish", "summary": {"changed": "<summary>", "verified": "<summary>", "deferred": "<summary>", "notDone": "<summary>", "open": "<summary>", "notes": "<summary>"}, "unresolvedCompare": true}',
  );
  expect(prompt).toContain("unresolved-compare event");
  expect(prompt).toContain("exits 4 instead of 0");
  // The marker is the only machine-readable record of the compare, so the prompt
  // must state that consequence and the instruction to set it, or the parent has
  // no reason to comply beyond the rule (#286).
  expect(prompt).toContain(
    "That marker is the only machine-readable record of the compare. Nothing else in the run distinguishes an omitted marker from a verified finish. So always set it for an unresolved compare.",
  );
});

// Usefulness: verifies the headless result payload carries the reviewer reviewed
// state, so the orchestrator sees the same runtime identity the child cannot
// misreport (issue #217).
test("resultPrompt carries the reviewed state for a reviewer result", () => {
  const reviewed = { head: "abc", clean: true, exact: true, digest: "d" };
  const prompt = resultPrompt({
    result: { role: "reviewer", status: "ok", response: "done", reviewed },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"reviewed"');
  expect(prompt).toContain('"digest":"d"');
});

// Usefulness: verifies resultPrompt carries the outside-block report labels of a worker result
// (issue #1907) and a reviewer result (issue #1910).
test("resultPrompt carries the outside-block report labels of each role", () => {
  for (const role of ["worker", "reviewer"]) {
    const prompt = resultPrompt({
      result: {
        role,
        status: "ok",
        response: "done",
        reportOutsideBlockLabels: ["Why"],
      },
      stepsUsed: 1,
      maxSteps: 3,
    });
    expect(prompt, role).toContain('"reportOutsideBlockLabels"');
    expect(prompt, role).toContain('"Why"');
  }
});

// Usefulness: verifies the headless result payload carries why the one repair turn did not recover
// the block, so a headless parent sees the outcome the dispatch envelope names (issue #2015).
test("resultPrompt carries the repair outcome of a null report", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "Conclusion: done",
      report: null,
      reportMissingLabels: ["Blockers"],
      reportRepairOutcome: "mismatched",
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"reportRepairOutcome":"mismatched"');
});

// Usefulness: verifies the headless result payload carries the unknown report key names of a
// refused record, so a headless parent sees the cause a dispatch envelope names (issue #2428).
test("resultPrompt carries the unknown report keys of a refused record", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      report: null,
      reportUnknownKeys: ["questions"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"reportUnknownKeys":["questions"]');
});

// Usefulness: verifies issue #2452 - the headless result prompt forwards the missing report labels
// of each role, names only those labels, and omits the field for a complete report.
test("resultPrompt forwards the missing report labels of each role", () => {
  const payloadOf = (prompt) =>
    JSON.parse(prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1));
  for (const role of ["worker", "reviewer"]) {
    const missing = payloadOf(
      resultPrompt({
        result: {
          role,
          status: "ok",
          response: "done",
          report: null,
          reportMissingLabels: ["Why"],
        },
        stepsUsed: 1,
        maxSteps: 3,
      }),
    );
    expect(missing.reportMissingLabels, role).toEqual(["Why"]);
    const complete = payloadOf(
      resultPrompt({
        result: {
          role,
          status: "ok",
          response: "done",
          report: { conclusion: "done", why: "ok", blockers: "none" },
          reportMissingLabels: [],
        },
        stepsUsed: 1,
        maxSteps: 3,
      }),
    );
    expect(complete, role).not.toHaveProperty("reportMissingLabels");
  }
});

// Usefulness: verifies issue #2156 — the headless parent receives the null report so it can key the
// follow-up turn on `report: null` instead of the response text.
test("resultPrompt carries the null report of a parse miss", () => {
  const prompt = resultPrompt({
    result: { role: "worker", status: "ok", response: "no block here", report: null },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"report":null');
});

// Usefulness: verifies a parsed headless report omits the response text and carries neither response nor raw.
test("resultPrompt omits the response when the report parses", () => {
  const marker = "UNIQUE-PARSED-RESPONSE-TEXT";
  const report = { conclusion: "done", why: "ok", blockers: "none" };
  const prompt = resultPrompt({
    result: { role: "worker", status: "ok", response: marker, report },
    stepsUsed: 1,
    maxSteps: 3,
  });
  const json = prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1);
  const payload = JSON.parse(json);
  expect(prompt).not.toContain(marker);
  expect(prompt).not.toContain('"response"');
  expect(prompt).not.toContain('"raw"');
  expect(payload).not.toHaveProperty("response");
  expect(payload).not.toHaveProperty("raw");
  expect(payload.report).toEqual(report);
  expect(prompt).toContain(`\n${JSON.stringify(payload)}\n\n`);
});

// Usefulness: verifies a null headless report sends the whole response exactly once as raw.
test("resultPrompt sends a null report response once as raw", () => {
  const response = `${"x".repeat(3000)}-END`;
  const prompt = resultPrompt({
    result: { role: "worker", status: "ok", response, report: null },
    stepsUsed: 1,
    maxSteps: 3,
  });
  const json = prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1);
  const payload = JSON.parse(json);
  expect(prompt.split(response).length - 1).toBe(1);
  expect(payload).not.toHaveProperty("response");
  expect(payload.raw).toBe(response);
  expect(payload.report).toBeNull();
  expect(prompt).toContain(`\n${JSON.stringify(payload)}\n\n`);
});

// Usefulness: verifies a worker outside-block exception sends raw with the full response, and a report with no pointer sends no raw.
test("resultPrompt sends raw for a worker outside-block exception", () => {
  const exceptionResponse = [
    "The runner holds no failing line.",
    "",
    "The gate shows every job green.",
    "",
    "Conclusion: done",
    "Why: the evidence above",
    "Blockers: none",
  ].join("\n");
  const exceptionReport = { conclusion: "done", why: "the evidence above", blockers: "none" };
  const withException = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: exceptionResponse,
      report: exceptionReport,
      reportOutsideBlockException: true,
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  const payloadOf = (prompt) =>
    JSON.parse(prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1));
  expect(payloadOf(withException).raw).toBe(exceptionResponse);
  expect(withException.split(JSON.stringify(exceptionResponse)).length - 1).toBe(1);
  expect(withException).not.toContain('"response"');
  const noPointer = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "Conclusion: done\nWhy: ok\nBlockers: none",
      report: { conclusion: "done", why: "ok", blockers: "none" },
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(payloadOf(noPointer)).not.toHaveProperty("raw");
});

// Usefulness: verifies the headless result prompt carries the reviewer verdict from the validated record.
test("resultPrompt carries the reviewer verdict from the record", () => {
  const report = { conclusion: "done", why: "ok", blockers: "none" };
  const make = (verdict) => ({
    role: "reviewer",
    status: "ok",
    response: "raw response",
    report,
    verdict,
  });
  const payloadOf = (prompt) =>
    JSON.parse(prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1));
  const accept = resultPrompt({ result: make("accept"), stepsUsed: 1, maxSteps: 3 });
  const reject = resultPrompt({ result: make("reject"), stepsUsed: 1, maxSteps: 3 });
  expect(payloadOf(accept).verdict).toBe("accept");
  expect(payloadOf(reject).verdict).toBe("reject");
  expect(accept).not.toBe(reject);
});

// The result prompt of a child turn that returned a null report, where the follow-up rule arrives.
const nullReportPrompt = (role, mode = null) =>
  resultPrompt({
    result: { role, status: "ok", report: null, response: "no record" },
    stepsUsed: 1,
    maxSteps: 10,
    mode,
  });

// Usefulness: verifies the json null-report re-ask sentence itself asks for the report record with keys in order, inside that sentence only.
test("the headless prompt re-ask sentence asks for the report record", () => {
  for (const role of ["worker", "reviewer"]) {
    const prompt = nullReportPrompt(role);
    const start = prompt.indexOf(`A ${role} result with \`report: null\` gets one`);
    expect(start).toBeGreaterThan(-1);
    const end = prompt.indexOf("never on the child CLI.", start);
    const sentence = prompt.slice(start, end);
    expect(sentence).toContain("report record");
    expect(sentence).toContain("keys in order");
    expect(sentence).not.toContain("closing block");
    expect(sentence).not.toContain("labels in order");
  }
});

// Usefulness: verifies issue #2156 — a headless result with a null report gets one run_worker or
// run_reviewer turn for the closing block alone, keyed on the envelope field and not the CLI.
test("the headless prompt asks for the closing block alone when report is null", () => {
  for (const role of ["worker", "reviewer"]) {
    const next = nullReportPrompt(role);
    expect(next).toContain(
      `A ${role} result with \`report: null\` gets one run_${role} turn of the same role. That turn asks only for the previous turn's report record, with keys in order and no new work.`,
    );
    expectRule(next, /never use .*response text/i, /report/i, /verdict/i);
    expectRule(next, /report: null/, /never on the child CLI/i);
  }
  const prompt = nullReportPrompt("reviewer");

  expectRule(prompt, /never use .*response text/i, /report/i, /verdict/i);
  expectRule(prompt, /report: null/, /never on the child CLI/i);
  // A reviewer follow-up credits the restated verdict only on an exact, unchanged snapshot.
  expectRule(prompt, /reviewer follow-up/i, /restated verdict/i, /exact snapshot/i);
  expectRule(
    prompt,
    /both/i,
    /null-report reviewer turn/i,
    /follow-up result/i,
    /reviewed\.exact: true/i,
  );
  expectRule(prompt, /same `reviewed\.head` and `reviewed\.digest`/i);
  expectRule(prompt, /otherwise/i, /restated verdict as void/i);
  expectRule(
    prompt,
    /exact value is not true/i,
    /head or digest differs/i,
    /reviewed state is absent/i,
  );
  expectRule(prompt, /full run_reviewer turn/i, /current state/i);
});

// Usefulness: verifies the headless result prompt names the outside-block field for a result that carries it and its restatement turn (issue #1910).
test("the headless result prompt states the outside-block report label rule", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      report: { conclusion: "done", why: "ok", blockers: "none" },
      reportOutsideBlockLabels: ["Why"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expectRule(prompt, /reportOutsideBlockLabels/, /report record/i);
  expectRule(prompt, /worker or reviewer report/i);
  expectRule(
    prompt,
    /dispatch one turn of the same role/i,
    /named result inside the report record/i,
  );
});

// Usefulness: verifies resultPrompt carries the copied task label names of a result (issue #1914).
test("resultPrompt carries the copied task label names", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      reportCopiedTaskLabels: ["Conclusion", "Why"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"reportCopiedTaskLabels"');
  expect(prompt).toContain('"Conclusion"');
  expect(prompt).toContain('"Why"');
});

// Usefulness: verifies the headless result prompt names the copied task label field and its restatement
// turn (issue #1914).
test("the headless result prompt states the copied task label rule", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      reportCopiedTaskLabels: ["Conclusion"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expectRule(prompt, /reportCopiedTaskLabels/, /init task/i);
  expectRule(prompt, /dispatch one turn of the same role/i, /copied/i);
});

// Usefulness: verifies the headless result payload carries the inherited temporary directory
// entries a reviewer turn left, so a headless parent holds what a `role dispatch` envelope carries
// (issue #1024).
test("resultPrompt carries the inherited temporary directory entries of a reviewer result", () => {
  const prompt = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "done",
      inheritedTmpdirEntries: ["m54-3db54ca8"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"inheritedTmpdirEntries"');
  expect(prompt).toContain("m54-3db54ca8");
  expect(prompt).not.toContain('"inheritedTmpdirPresent"');
  expect(prompt).not.toContain('"inheritedTmpdirSettled"');
});

// Usefulness: verifies the result prompt with the field states that the inherited temporary directory field is a
// diagnostic that creates no open item (issue #1616).
test("the headless prompt creates no open item from the inherited temporary directory entries", () => {
  const prompt = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "done",
      inheritedTmpdirEntries: ["m54-3db54ca8"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain("inheritedTmpdirEntries");
  expect(prompt).toMatch(/It is a diagnostic/i);
  expect(prompt).toMatch(/creates no open item/i);
  expect(prompt).not.toContain("inheritedTmpdirPresent");
  expect(prompt).not.toContain("inheritedTmpdirSettled");
});

// Usefulness: verifies ADR 0095 states only the evidence that a headless parent holds. A runtime
// cleanup warning reaches the operator, never the parent, so the prompt must not report it under
// open (issue #1616).
test("the headless prompt adds no open item for a runtime cleanup failure", () => {
  const prompt = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "done",
      inheritedTmpdirEntries: ["m54-3db54ca8"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).not.toMatch(/cleanup[^.]*report it under open/i);
  expect(prompt).toMatch(/cleanup failure[^.]*runtime warning/i);
  expect(prompt).toMatch(/parent adds no open item/i);
});

// Usefulness: verifies the headless prompt no longer refuses a finish for an inherited temporary
// directory name. The parent rule carries only the names that still exist (issue #1559).
test("the headless prompt refuses no finish for an inherited temporary directory name", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expect(prompt).not.toContain("It refuses a finish whose open still lists");
});

// Usefulness: verifies the headless result payload carries the package store entries a reviewer
// turn changed, so a headless parent holds what a `role dispatch` envelope carries (issue #1045).
test("resultPrompt carries the package store entries of a reviewer result", () => {
  const prompt = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "done",
      packageStoreEntries: ["v11/projects/hash1"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"packageStoreEntries"');
  expect(prompt).toContain("v11/projects/hash1");
});

// Usefulness: verifies the headless result payload carries a main work tree change restored inside
// a worker window (issue #1556). A headless parent then holds what a `role dispatch` envelope
// carries.
test("resultPrompt carries the in-turn main work tree change of a worker result", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "ok",
      response: "done",
      mainWorkTreeChangedInTurn: ["init.txt"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"mainWorkTreeChangedInTurn"');
  expect(prompt).toContain("init.txt");
});

// Usefulness: verifies the headless prompt states the completion rule and its
// mode mapping: a worker change needs a later reviewer accept, a run with no
// worker turn finishes on the report, and the loop policy stays interactive
// (issue #234, issue #328). The gate the rule describes is covered where it runs,
// in `--require-accept refuses a finish after a worker turn with no later review`
// and `--require-accept refuses a finish that relies on a worker Checks line` in
// tests/role/finish.abort.test.mjs, so this check covers the prompt text.
test("initialPrompt states the completion rule and its mode mapping", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  // The completion rule, with the negation bound to the action, so a finish
  // before a reviewer accept cannot read as a finish after one.
  expectRule(prompt, /do not finish[^.!?]{0,60}changed state[^.!?]{0,60}reviewer accept/i);
  // The accept that satisfies it is the one a later reviewer turn returns for that
  // state, and finish waits for it.
  expectRule(
    prompt,
    /finish[^.!?]{0,40}\b(?:only|once|until)\b/i,
    /reviewer/i,
    /record with verdict accept/i,
  );
  // With no worker turn, the task is review-only: finish on the reviewer report
  // whatever the verdict, and record that verdict in verified.
  expectRule(prompt, /worker/i, /review-only/i, /\bfinish\b/i);
  expectRule(prompt, /record[^.!?]{0,40}verified/i, /verdict/i);
  expect(prompt).toContain("This headless loop chooses its own action order");
});

// Usefulness: verifies the prompt states the tracking-edit rule: a worker turn, or the missing edit under notDone with the unrun item deferred (issue #2092).
test("the headless prompt dispatches a task-required tracking edit or records notDone", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expectRule(
    prompt,
    /task requires a deferred or unverified item to be tracked elsewhere/i,
    /dispatch one worker turn/i,
    /before the final reviewer turn/i,
  );
  expectRule(prompt, /still undone at finish/i, /missing edit/i, /notDone/i);
  expectRule(prompt, /keep the unrun item itself under deferred/i);
  // The fallback applies for any reason, so no turn count gates it.
  expect(prompt).not.toMatch(/no turn remains|remaining step/i);
});

// Usefulness: verifies review-only records a missing tracking edit without a worker edit order.
test("a review-only prompt records a missing tracking edit without a worker order", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, mode: "review-only" });
  expectRule(prompt, /missing tracking edit/i, /notDone/i);
  expectRule(prompt, /unrun item itself under deferred/i);
  expectRule(prompt, /later reviewer report/i, /earlier judgment/i, /no item is needed/i);
  expect(prompt).not.toContain("dispatch one worker turn");
  expect(prompt).not.toContain("Dispatch a remote-only worker edit");
});

// Usefulness: verifies the tracking rule applies when the task names the tracker and a later review overrules an earlier no-item judgment (issue #2103).
test("the tracking rule applies when the task names the tracker and a review names an unrun check", () => {
  const task =
    "A verification gap (a check that needs a live run or another OS) goes as a checklist item on open issue #139.";
  const prompt = initialPrompt({ task, maxSteps: 10 });
  // The task names a live run, so strip it: only a prompt rule satisfies each term below.
  const [rules] = prompt.split("User Task:");
  expect(rules).not.toContain(task);

  const namesTracker = [
    /\balso (?:holds|applies) when the task names where/i,
    /live run or another OS/i,
    /is tracked/i,
  ];
  // A plain negation of the override reads the same, so any of these forms passes.
  const neverOverrides = [
    /worker's earlier judgment/i,
    /no item is needed/i,
    /\b(?:never|does not|no longer) overrides?\b/i,
    /later reviewer report/i,
    /unrun live or other-OS check/i,
  ];
  // The conditional word stays bound to the clause, so an "Unless" reversal fails.
  const workerTurn = [
    /when the task (?:requires|needs) a deferred or unverified item to be tracked elsewhere/i,
    /dispatch one worker turn for (?:that|the) edit/i,
    /before the final reviewer turn/i,
  ];
  // The conditional word, the joined outcomes, and the notDone record stay in one clause.
  const notDone = [
    /when the tracking edit is still undone at finish/i,
    /(?:record|note) the missing edit (?:under|in) notDone/i,
    /and keep the unrun item itself under deferred/i,
  ];
  const clauseChecks = {
    namesTracker: (text) => {
      expectRule(text, ...namesTracker);
      expectNoNegation(text, /when the task names where/i);
    },
    neverOverrides: (text) => expectRule(text, ...neverOverrides),
    workerTurn: (text) => {
      expectRule(text, ...workerTurn);
      expectNoNegation(text, /dispatch one worker turn/i);
    },
    notDone: (text) => {
      expectRule(text, ...notDone);
      expectNoNegation(text, /missing edit/i);
    },
  };
  for (const check of Object.values(clauseChecks)) check(rules);

  const mutants = [
    [
      "the task-names-where condition dropped",
      rules.replace(/the task names where/i, ""),
      "namesTracker",
    ],
    [
      "the tracker condition negated",
      rules.replace(
        /(?:holds|applies) when the task names where/i,
        "holds unless the task names where",
      ),
      "namesTracker",
    ],
    [
      "the live-run alternative changed to and",
      rules.replace("live run or another OS", "live run and another OS"),
      "namesTracker",
    ],
    [
      "the tracker scope word changed to only",
      rules.replace(
        /\balso (?:holds|applies) when the task names where/i,
        "only holds when the task names where",
      ),
      "namesTracker",
    ],
    [
      "the never-overrides negation removed",
      rules.replace(/\b(?:never|does not|no longer) overrides?\b/i, "overrides"),
      "neverOverrides",
    ],
    [
      "the never-overrides clause moved to another claim",
      rules.replace(/\b(?:never|does not|no longer) overrides?\b/i, "stays valid against"),
      "neverOverrides",
    ],
    [
      "the override actor changed to reviewer",
      rules.replace(/worker's earlier judgment/i, "reviewer's earlier judgment"),
      "neverOverrides",
    ],
    [
      "the condition inverted with unless",
      rules.replace(
        /\bwhen the task (?:requires|needs) a deferred or unverified item/i,
        "Unless the task requires a deferred or unverified item",
      ),
      "workerTurn",
    ],
    [
      "the worker edit object changed to check",
      rules.replace(/worker turn for (?:that|the) edit/i, "worker turn for that check"),
      "workerTurn",
    ],
    [
      "the worker turn moved out of the clause",
      rules.replace(
        /before the final reviewer turn/gi,
        ". This turn comes before the final reviewer turn",
      ),
      "workerTurn",
    ],
    [
      "the worker turn moved after the final reviewer turn",
      rules.replace(/before the final reviewer turn/gi, "after the final reviewer turn"),
      "workerTurn",
    ],
    [
      "notDone moved out of the fallback clause",
      rules.replace(/(?<=(?:record|note) the missing edit[^.]{0,40})notDone/i, "the record"),
      "notDone",
    ],
    [
      "the fallback condition inverted with unless",
      rules.replace(
        /when the tracking edit is still undone at finish/i,
        "Unless the tracking edit is still undone at finish",
      ),
      "notDone",
    ],
    [
      "the notDone preposition changed to outside",
      rules.replace(/((?:record|note) the missing edit )(?:under|in)( notDone)/i, "$1outside$3"),
      "notDone",
    ],
    [
      "the fallback outcomes joined with or",
      rules.replace(
        /and keep the unrun item itself under deferred/i,
        "or keep the unrun item itself under deferred",
      ),
      "notDone",
    ],
    [
      "the notDone fallback negated",
      rules.replace(/(?:record|note) the missing edit/i, "do not record the missing edit"),
      "notDone",
    ],
  ];
  for (const [name, mutant, clause] of mutants) {
    expect(mutant, name).not.toBe(rules);
    expect(() => clauseChecks[clause](mutant), name).toThrow();
  }

  // The touched completion item keeps six sentences and 25 words a sentence in each shell form.
  const completionItem = (text) => {
    const lines = text.split("\n");
    const start = lines.findIndex((line) =>
      line.startsWith("- Dispatch a remote-only worker edit"),
    );
    expect(start, "no completion item").toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((line, index) => index > start && !line.startsWith("  - "));
    return (end === -1 ? lines.slice(start) : lines.slice(start, end)).join(" ");
  };
  const renders = {};
  for (const platform of ["linux", "win32"]) {
    renders[platform] = initialPrompt({
      task,
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      waitCommand: waitChecksCommand({
        execPath: "/opt/node",
        cliPath: "/opt/agent-loops/src/cli.mjs",
        cwd: "/work tree",
        platform,
      }),
    });
  }
  // The two shell forms differ, so each render is a real platform prompt.
  expect(renders.linux).not.toBe(renders.win32);
  for (const [platform, rendered] of Object.entries(renders)) {
    const sentences = sentencesOf(completionItem(rendered)).filter(Boolean);
    expect(sentences.length, platform + " item sentences").toBeLessThanOrEqual(6);
    for (const sentence of sentences) {
      const words = sentence.replace(/^-\s+/, "").split(/\s+/);
      expect(words.length, platform + ": " + sentence).toBeLessThanOrEqual(25);
    }
  }
});

// Usefulness: verifies a review-only headless run states the mapping the mode
// already carries in the interactive path: no worker dispatch, a finish that
// needs a dispatched reviewer turn, and the review-only summary mapping. A run
// without `--mode` keeps the mode-free prompt, so the block cannot reach a run
// that did not ask for it (issue #337).
test("a review-only run states the review-only mapping", () => {
  const reviewOnly = initialPrompt({ task: "T", maxSteps: 10, mode: "review-only" });
  expectRule(reviewOnly, /review-only/i, /do not dispatch[^.!?]{0,40}worker/i);
  expectRule(reviewOnly, /runtime/i, /refuses[^.!?]{0,40}run_worker/i);
  // The finish the mode records needs a reviewer turn, so the prompt states that
  // gate rather than leaving the orchestrator to guess (issue #337).
  expectRule(reviewOnly, /runtime/i, /refuses[^.!?]{0,40}finish/i, /reviewer turn/i);
  // The gate is on the dispatched turn, and the summary is not compared with the
  // reviewer result, so the prompt tells the orchestrator to record the status.
  expectRule(reviewOnly, /runtime also refuses a finish until a reviewer turn has run/i);
  expectRule(reviewOnly, /does not compare the summary with the reviewer result/i);
  expectRule(reviewOnly, /even when that turn ends in an error/i);
  expectRule(
    reviewOnly,
    /record the reviewer status and verdict in verified/i,
    /error|missing report/i,
  );
  expectRule(reviewOnly, /Blockers/i, /open/i);
  // The mode-free prompt carries none of it, so an ordinary run is untouched.
  const noMode = initialPrompt({ task: "T", maxSteps: 10 });
  expect(noMode).not.toContain("This run is review-only");
  expect(reviewOnly).not.toBe(noMode);
  // A work-first or review-first run states its own mode and takes both gates.
  for (const mode of ["work-first", "review-first"]) {
    const prompt = initialPrompt({ task: "T", maxSteps: 10, mode, pr: 42, requireCi: 42 });
    expect(prompt).toContain(`This run is ${mode}`);
    expect(prompt).toContain("--require-ci 42");
  }
});

// Usefulness: verifies review-only omits worker dispatch and other modes omit review-only summary rules.
test("each mode renders only its own dispatch and summary rules", () => {
  const base = { task: "T", maxSteps: 10 };
  const reviewOnly = initialPrompt({ ...base, mode: "review-only" });
  expect(reviewOnly).not.toContain('"action": "run_worker"');
  expect(reviewOnly).not.toContain("Dispatch worker");
  expect(reviewOnly).not.toContain("run_worker and run_reviewer actions allow only");
  expect(reviewOnly).toContain(
    "In review-only mode, Blockers go into open, Notes go into notes, and reviewer Deferred items go into deferred.",
  );
  for (const mode of ["work-first", "review-first", null]) {
    const prompt = initialPrompt({ ...base, mode });
    expect(prompt, String(mode)).toContain('"action": "run_worker"');
    expect(prompt, String(mode)).toContain("1. Dispatch worker:");
    expect(prompt, String(mode)).toContain(
      "The run_worker and run_reviewer actions allow only action and prompt.",
    );
    expect(prompt, String(mode)).not.toContain("In review-only mode");
    expect(prompt, String(mode)).not.toMatch(/Blockers go into open/);
  }
});

// Usefulness: verifies a review-only prompt carries no worker dispatch rule for an accepted
// note, while every other mode keeps that rule, so a run with no worker turn is not told to use one.
test("only non-review-only prompts carry the accepted-note worker rule", () => {
  const noteRule =
    "Do not send an accepted note to the worker automatically. To act on a note, dispatch the worker for that change, then obtain another reviewer accept on the new state before finish.";
  const reviewOnly = initialPrompt({ task: "T", maxSteps: 10, mode: "review-only" });
  expect(reviewOnly).not.toContain("accepted note");
  expect(reviewOnly).not.toContain("dispatch the worker for that change");
  expect(reviewOnly).toContain("still goes into open.\n- In review-only mode");
  for (const mode of ["work-first", "review-first", null]) {
    expect(initialPrompt({ task: "T", maxSteps: 10, mode }), String(mode)).toContain(noteRule);
  }
  const continuedReviewOnly = initialPrompt({
    task: "T",
    maxSteps: 10,
    mode: "review-only",
    continued: true,
  });
  expect(continuedReviewOnly).not.toContain("accepted note");
});

// Usefulness: the bound rule and its ceiling need a worker to dispatch, so review-only omits them.
// Every mode that can dispatch a worker keeps the rule and its ceiling (issues #2465, #2544, #2712).
test("only non-review-only prompts tell the parent to close a finding class with the worker", () => {
  const rule =
    "After a first valid reject of one class, tell the worker to list every instance of the class from a repository search and to close all of them in one turn. If the class has no fixed bound, state its bound in one sentence (what counts, what does not, and why) in that worker prompt, give the same sentence in the next reviewer prompt, and have each worker report before that review repeat it in `conclusion`. The bound never leaves out an acceptance item, a weakened guard, a regression on an input in normal use, or a false statement in the change.";
  const ceilingSentences = [
    "Except for those four items, the bound is never wider than the task, its acceptance, and its constraints.",
    "When a finding needs a wider bound, record it in `deferred`, or ask the maintainer.",
    "Before you state a bound or change a rule of the task, compare the text with the original task text.",
  ];
  const ceiling = ceilingSentences.join(" ");
  for (const [render, continued] of [
    ["initial", false],
    ["continued", true],
  ]) {
    const reviewOnly = initialPrompt({ task: "T", maxSteps: 10, mode: "review-only", continued });
    for (const fragment of [
      "first valid reject",
      "close all of them",
      "no fixed bound",
      "what counts, what does not",
      "that worker prompt",
      "same sentence",
      "worker report before that review",
      "The bound",
      "an acceptance item, a weakened guard",
      "false statement in the change",
    ]) {
      expect(reviewOnly, `${render} ${fragment}`).not.toContain(fragment);
    }
    for (const sentence of ceilingSentences) {
      expect(reviewOnly, `${render} ${sentence}`).not.toContain(sentence);
    }
    expect(reviewOnly, render).not.toContain(ceiling);
    for (const mode of ["work-first", "review-first", null]) {
      const prompt = initialPrompt({ task: "T", maxSteps: 10, mode, continued });
      expect(prompt, `${render} ${mode}`).toContain(rule);
      expect(prompt, `${render} ${mode}`).toContain(ceiling);
    }
  }
});

// Usefulness: verifies the review-only prompt holds none of the worker-only rules and keeps each reworded rule, while work-first, review-first, and no mode hold each worker rule in its own block, so a reverted gate for any one rule fails (issue #2369).
test("a review-only prompt holds none of the worker-only rules and keeps the reworded rules", () => {
  const lockBody = {
    read: [{ shell: "bash", command: "node cli body-lock read" }],
    replace: [{ shell: "bash", command: "node cli body-lock replace" }],
    append: [{ shell: "bash", command: "node cli body-lock append" }],
  };
  const render = (mode, extra = {}) =>
    initialPrompt({ task: "T", maxSteps: 10, mode, bodyLock: lockBody, ...extra });
  const between = (text, start, end) => {
    const from = text.indexOf(start);
    expect(from, start).toBeGreaterThanOrEqual(0);
    const to = end === undefined ? -1 : text.indexOf(end, from);
    return text.slice(from, to === -1 ? undefined : to);
  };
  const bullet = (text, prefix) => {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line.startsWith(prefix));
    if (start === -1) return "";
    const block = [lines[start]];
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith("  ")) break;
      block.push(line);
    }
    return block.join("\n");
  };
  const parentRules = (text) =>
    between(text, "Apply these parent rules:", "A change outside the work tree, such as");
  const reviewOnly = render("review-only");
  const others = ["work-first", "review-first", null].map((mode) => render(mode));

  // Role list and step charge: only the reviewer role and run_reviewer charge in review-only.
  const roleBlock = (text) =>
    between(text, "You have", "A step is consumed only when you dispatch a child role");
  expect(roleBlock(reviewOnly)).toContain("- reviewer:");
  expect(roleBlock(reviewOnly)).not.toContain("- worker:");
  for (const prompt of others) {
    expect(roleBlock(prompt)).toContain("- worker:");
    expect(roleBlock(prompt)).toContain("- reviewer:");
  }
  const stepLine = (text) => text.split("\n").find((line) => line.startsWith("A step is consumed"));
  expect(stepLine(reviewOnly)).toContain("(run_reviewer)");
  expect(stepLine(reviewOnly)).not.toContain("run_worker");
  for (const prompt of others) expect(stepLine(prompt)).toContain("(run_worker or run_reviewer)");

  // Completion: review-only finishes on the reviewer report whatever the verdict.
  const completion = (text) => between(text, "Completion:", "- This headless loop");
  expect(completion(reviewOnly)).not.toContain(
    "Do not finish while the latest changed state lacks a reviewer accept",
  );
  expect(completion(reviewOnly)).not.toContain("After any worker turn");
  expect(completion(reviewOnly)).not.toContain("When no worker turn has run");
  expect(completion(reviewOnly)).toContain("Do not finish before a reviewer turn has run");
  expect(completion(reviewOnly)).toContain(
    "Finish after the reviewer report, whatever the verdict, and record the verdict in verified",
  );
  for (const prompt of others) {
    expect(completion(prompt)).toContain(
      "Do not finish while the latest changed state lacks a reviewer accept",
    );
    expect(completion(prompt)).toContain("After any worker turn");
    expect(completion(prompt)).toContain("When no worker turn has run, the task is review-only");
  }

  // Report format: the report:null rule of each mode arrives with the null report of its role.
  const rule = nullReportPrompt("reviewer", "review-only");
  expect(rule).not.toContain("run_worker turn");
  expect(rule).toContain("A reviewer result with `report: null` gets one run_reviewer turn");
  expect(rule).toContain("Never use the response text");
  expect(rule).toContain("credit the restated verdict only on an exact snapshot");
  expect(rule).toContain("treat the restated verdict as void");
  expect(rule).toContain("Dispatch a full run_reviewer turn");
  for (const mode of ["work-first", "review-first", null]) {
    expect(nullReportPrompt("worker", mode)).toContain("gets one run_worker turn");
    expect(nullReportPrompt("reviewer", mode)).toContain("gets one run_reviewer turn");
  }

  // Checks paragraph: no worker checks clause in review-only.
  const checksBlock = (text) =>
    between(text, "Every child turn reports a checks value", "A reviewer result carries");
  expect(checksBlock(reviewOnly)).toContain("checks is null when the child omits it");
  expect(checksBlock(reviewOnly)).toContain("Only the reviewer checks value is a gate input");
  expect(checksBlock(reviewOnly)).not.toContain("worker checks value");
  for (const prompt of others) expect(checksBlock(prompt)).toContain("worker checks value");

  // Reviewed-state paragraph: no worker prompt or push sentences in review-only.
  const reviewedBlock = (text) =>
    between(text, "A reviewer result carries", "In a headless run, the task names the PR number");
  expect(reviewedBlock(reviewOnly)).toContain("head, clean, exact, and digest");
  expect(reviewedBlock(reviewOnly)).toContain(
    "A task is PR work when its change is delivered on a pull request",
  );
  expect(reviewedBlock(reviewOnly)).toContain(
    "The run supplies the PR number, and the head commit comes from that PR",
  );
  expect(reviewedBlock(reviewOnly)).not.toContain("name the PR branch in the worker prompt");
  expect(reviewedBlock(reviewOnly)).not.toContain("named-refspec push rule");
  expect(reviewedBlock(reviewOnly)).not.toContain("named-refspec push rule.");
  for (const prompt of others) {
    expect(reviewedBlock(prompt)).toContain("name the PR branch in the worker prompt");
    expect(reviewedBlock(prompt)).toContain("named-refspec push rule.");
    expect(reviewedBlock(prompt)).not.toContain("matching push-default warning");
  }

  // PR body lead: no after-push body or title rule in review-only.
  const prLead = (text) =>
    between(text, "In a headless run, the task names the PR number", "- Compare reviewed.head");
  expect(prLead(reviewOnly)).toContain("Apply these parent rules:");
  expect(prLead(reviewOnly)).not.toContain("After each push");
  expect(prLead(reviewOnly)).not.toContain("updates the PR body");
  expect(prLead(reviewOnly)).not.toContain("saw no earlier head");
  expect(prLead(reviewOnly)).not.toContain(
    "The body describes only the committed or published repository state",
  );
  // Issue #2539: the PR body lead defines a local probe, and review-only has no such lead.
  const probeDefinition =
    "A local probe is a throwaway script, repository, or input that is not committed. The body may list the result of a documented project command, such as the test, format, or lint command, that ran on the pushed head.";
  expect(reviewOnly).not.toContain(probeDefinition);
  for (const prompt of others) {
    expect(prLead(prompt)).toContain("After each push");

    expect(prLead(prompt)).toContain("updates the PR body and title in place");
    expect(prLead(prompt)).toContain(
      "Both describe the whole change of the pushed head against the base branch, for a reader who saw no earlier head.",
    );
    expect(prLead(prompt)).toContain(
      "The body describes only the committed or published repository state",
    );
    expect(prLead(prompt)).toContain(probeDefinition);
  }

  // Parent rules kept in review-only: compare, clean, accept without checks, unresolved head, marker.
  for (const prompt of [reviewOnly, ...others]) {
    expect(parentRules(prompt)).toContain("Compare reviewed.head with the PR head before finish");
    expect(parentRules(prompt)).toContain("Require reviewed.clean: true for PR work");
    expect(parentRules(prompt)).toContain("Treat an accept without a non-empty checks value");
    expect(parentRules(prompt)).toContain("When the PR head cannot be resolved");
    expect(parentRules(prompt)).toContain("unresolvedCompare");
  }

  // Closing keyword: review-only records the finding under open instead of dispatching.
  const closing = (text) => bullet(text, "- When a PR resolves its issue only in part");
  expect(closing(reviewOnly)).toContain("read the commit messages of the PR branch before finish");
  expect(closing(reviewOnly)).toContain("A closing keyword in one");
  expect(closing(reviewOnly)).toContain("Record the finding under `open`");
  expect(closing(reviewOnly)).not.toContain("Dispatch a worker to remove it");
  for (const prompt of others) expect(closing(prompt)).toContain("Dispatch a worker to remove it");

  // Missing closing issue: review-only records it under open and keeps the non-default-base sub-rule.
  const missing = (text) => bullet(text, "- For PR work that must close an issue");
  expect(missing(reviewOnly)).toContain("read `closingIssuesReferences` on the PR before finish");
  expect(missing(reviewOnly)).toContain("A missing issue goes under `open`");
  expect(missing(reviewOnly)).not.toContain("A missing issue gets a worker turn");
  expect(missing(reviewOnly)).toContain(
    "When the PR base is not the default branch, skip that read",
  );
  expect(missing(reviewOnly)).toContain("needs a manual close after the merge");
  for (const prompt of others)
    expect(missing(prompt)).toContain(
      "A missing issue gets a worker turn before the final reviewer turn",
    );

  // Dropped parent rules: workTree, other checkout, and the shared body-edit block in both forms.
  expect(parentRules(reviewOnly)).not.toContain("A worker result carries workTree");
  expect(parentRules(reviewOnly)).not.toContain("dispatch a worker to commit or discard");
  expect(parentRules(reviewOnly)).not.toContain("edit landed in another checkout");
  for (const prompt of others) {
    expect(parentRules(prompt)).toContain("A worker result carries workTree");
    expect(parentRules(prompt)).toContain("dispatch a worker to commit or discard");
    expect(parentRules(prompt)).toContain("edit landed in another checkout");
  }
  expect(parentRules(reviewOnly)).not.toContain("body-lock for each read");
  expect(parentRules(reviewOnly)).not.toContain("read-write-read");
  for (const prompt of others) {
    expect(parentRules(prompt)).toContain("uses body-lock for each read, replace, or append call");
    expect(parentRules(prompt)).toContain("Each body-lock call takes the lock");
  }
  const reviewOnlyNoLock = render("review-only", { bodyLock: null });
  const othersNoLock = ["work-first", "review-first", null].map((mode) =>
    render(mode, { bodyLock: null }),
  );
  expect(parentRules(reviewOnlyNoLock)).not.toContain("read-write-read");
  expect(parentRules(reviewOnlyNoLock)).not.toContain("body-lock");
  for (const prompt of othersNoLock)
    expect(parentRules(prompt)).toContain("runs the edit as a read-write-read");

  // Out-of-tree lead: review-only drops the worker-applies wording and keeps the rest.
  const outOfTree = (text) =>
    text.split("\n").find((line) => line.startsWith("A change outside the work tree, such as"));
  expect(outOfTree(reviewOnly)).not.toContain("that a worker applies");
  expect(outOfTree(reviewOnly)).toContain("such as a service configuration on a remote host");
  expect(reviewOnly).toContain("An accept is the reviewer report on the out-of-tree state");
  for (const prompt of others) expect(outOfTree(prompt)).toContain("that a worker applies");

  // Durable path: kept in every mode.
  expect(reviewOnly).toContain("Name a durable path for a kept artifact");
  for (const prompt of others) expect(prompt).toContain("Name a durable path for a kept artifact");

  // Dependency setup: review-only keeps arrival and the reviewer install ban, and drops worker sentences.
  const deps = (text) => between(text, "The work tree arrives", "A linked work tree with");
  expect(deps(reviewOnly)).toContain("The work tree arrives with its dependencies installed");
  expect(deps(reviewOnly)).toContain("The reviewer installs none");
  expect(deps(reviewOnly)).not.toContain("No worker or reviewer installs them");
  expect(deps(reviewOnly)).not.toContain("Never tell a worker to link or junction");
  for (const prompt of others) {
    expect(deps(prompt)).toContain("No worker or reviewer installs them");
    expect(deps(prompt)).toContain("Never tell a worker to link or junction");
  }

  // Sparse checkout: the child finds the excluded paths in each mode.
  const sparse = (text) => between(text, "A linked work tree with", "Map the report fields");
  expect(sparse(reviewOnly)).toContain(
    "tell the reviewer to find the excluded paths, so the reviewer does not report them as deleted",
  );
  expect(sparse(reviewOnly)).not.toContain("state the affected paths");
  for (const prompt of others) {
    expect(sparse(prompt)).toContain(
      "tell the worker to find the excluded paths, so the worker does not restore them",
    );
    expect(sparse(prompt)).not.toContain("state the affected paths");
  }

  // Deferred carry-forward: review-only carries reviewer items forward with no worker-done clause.
  const deferredBullet = (text) => bullet(text, "- Carry each Deferred item forward");
  expect(deferredBullet(reviewOnly)).toContain("from every reviewer turn");
  expect(deferredBullet(reviewOnly)).not.toContain("worker or reviewer");
  expect(deferredBullet(reviewOnly)).not.toContain("later worker turn reports it done");
  expect(deferredBullet(reviewOnly)).toContain("The items that remain at finish go into deferred");
  for (const prompt of others) {
    expect(deferredBullet(prompt)).toContain("from every worker or reviewer turn");
    expect(deferredBullet(prompt)).toContain("later worker turn reports it done");
  }

  // Continued gate restored: review-only counts a returned reviewer report until a state change, and leaves a null report to the report:null rule.
  const continuedBlockOf = (text) =>
    between(text, "This run continues an earlier run", "Each child turn ends");
  const continuedReviewOnly = render("review-only", { continued: true, gateRestored: true });
  expect(continuedBlockOf(continuedReviewOnly)).toContain(
    "If its last reviewer turn returned a report, that report counts until a state change: a finish needs no new reviewer turn.",
  );
  expect(continuedBlockOf(continuedReviewOnly)).not.toContain(
    "If a reviewer turn ran on that state",
  );
  expect(continuedBlockOf(continuedReviewOnly)).not.toContain("until a worker turn");
  for (const mode of ["work-first", "review-first", null]) {
    const continued = render(mode, { continued: true, gateRestored: true });
    expect(continuedBlockOf(continued)).toContain("until a worker turn or state change");
  }
});

// Usefulness: verifies a review-only first prompt drops the PR status-read exception, the status-read step line, and the --require-accept continued sentence, while the other modes keep each, so reverting any one gate fails.
test("a review-only first prompt drops the status-read and require-accept sentences it cannot act on", () => {
  const render = (mode, extra = {}) =>
    initialPrompt({
      task: "T",
      maxSteps: 10,
      mode,
      cwd: "/tmp/work",
      waitCommand: null,
      bodyLock: null,
      ...extra,
    });
  const firstBlock = (text) =>
    text.slice(
      text.indexOf("You are the orchestrator"),
      text.indexOf("You must NOT write to GitHub"),
    );
  const continuedBlockOf = (text) =>
    text.slice(
      text.indexOf("This run continues an earlier run"),
      text.indexOf("Each child turn ends"),
    );
  const ban =
    "You must NOT edit files, and you must NOT run agent CLIs or background processes directly.";
  const exception =
    "The one exception is a pull request check status read, which a run that ends with a PR gate or a compare-head finish allows. The block below states it.";
  const reviewOnly = render("review-only");
  const others = ["work-first", "review-first", null].map((mode) => render(mode));
  expect(firstBlock(reviewOnly)).toContain(ban);
  expect(firstBlock(reviewOnly)).not.toContain(exception);
  expect(firstBlock(reviewOnly).trimEnd().endsWith(ban)).toBe(true);
  for (const prompt of others) {
    expect(firstBlock(prompt)).toContain(ban);
    expect(firstBlock(prompt)).toContain(exception);
    expect(firstBlock(prompt).includes(ban + " " + exception)).toBe(true);
  }
  const claudeReviewOnly = render("review-only", { orchestratorKind: "claude" });
  expect(firstBlock(claudeReviewOnly)).toContain(
    ban + "\nThis turn runs in plan mode as a write guard only",
  );
  expect(firstBlock(claudeReviewOnly)).not.toContain(exception);
  const stepLine = (text) =>
    text.split("\n").find((line) => line.startsWith("Actions that do NOT consume a step:"));
  expect(stepLine(reviewOnly)).toBe(
    "Actions that do NOT consume a step: finish, abort, and repair turns.",
  );
  for (const prompt of others)
    expect(stepLine(prompt)).toBe(
      "Actions that do NOT consume a step: finish, abort, repair turns, and the pull request check status read on a gated run.",
    );
  const continuedReviewOnly = continuedBlockOf(render("review-only", { continued: true }));
  expect(continuedBlockOf(continuedReviewOnly)).toContain(
    "treat the current state as unreviewed, and dispatch the reviewer on it before you finish.",
  );
  expect(continuedBlockOf(continuedReviewOnly)).not.toContain(
    "Under --require-accept the runtime refuses a finish until you do.",
  );
  for (const mode of ["work-first", "review-first", null]) {
    const continued = continuedBlockOf(render(mode, { continued: true }));
    expect(continued).toContain(
      "Under --require-accept the runtime refuses a finish until you do.",
    );
  }
  const restoredReviewOnly = continuedBlockOf(
    render("review-only", { continued: true, gateRestored: true }),
  );
  expect(restoredReviewOnly).toContain(
    "If its last reviewer turn returned a report, that report counts until a state change: a finish needs no new reviewer turn.",
  );
  expect(restoredReviewOnly).not.toContain(
    "Under --require-accept the runtime refuses a finish until you do.",
  );
});

// Usefulness: verifies every follow-up builder omits run_worker in review-only and keeps it elsewhere.
test("follow-up prompt builders list only actions the run mode accepts", () => {
  const base = { task: "T", maxSteps: 5 };
  const builders = [
    ["initialPrompt", (mode) => initialPrompt({ ...base, mode })],
    [
      "resultPrompt",
      (mode) =>
        resultPrompt({
          result: { role: "reviewer", status: "ok", response: "done" },
          stepsUsed: 1,
          maxSteps: 5,
          mode,
        }),
    ],
    ["refusalPrompt", (mode) => refusalPrompt("Finish refused: no reviewer turn.", mode)],
    ["planModeRetryPrompt", (mode) => planModeRetryPrompt("plan mode", mode)],
    ["repairPrompt", (mode) => repairPrompt("Unsupported action: foo", mode)],
  ];
  const offersWorker = (text) =>
    text.includes('"action": "run_worker"') || /Supported actions:[^\n]*run_worker/.test(text);
  for (const [name, build] of builders) {
    const reviewOnly = build("review-only");
    expect(offersWorker(reviewOnly), name).toBe(false);
    for (const mode of ["work-first", "review-first", null]) {
      expect(offersWorker(build(mode)), name + " " + String(mode)).toBe(true);
    }
  }
});

// Usefulness: verifies the remote-write rule in review-only keeps the full ban and every barred action in each of the five builders and drops the status-read sentence that run never permits, while the other modes keep that sentence, so reverting any one builder's mode pass fails (issue #2387).
test("the remote-write rule drops the status-read sentence only in review-only, in every builder", () => {
  const builders = [
    ["initialPrompt", (mode) => initialPrompt({ task: "T", maxSteps: 10, mode })],
    ["repairPrompt", (mode) => repairPrompt("bad action", mode)],
    [
      "resultPrompt",
      (mode) =>
        resultPrompt({
          result: { role: "reviewer", status: "ok", response: "done" },
          stepsUsed: 1,
          maxSteps: 5,
          mode,
        }),
    ],
    ["refusalPrompt", (mode) => refusalPrompt("Finish refused: no reviewer turn.", mode)],
    ["planModeRetryPrompt", (mode) => planModeRetryPrompt("plan mode", mode)],
  ];
  const ban = "You must NOT write to GitHub or any remote.";
  const statusRead =
    "A status read changes nothing, so it is not a write, and agent-loop role wait-checks stays allowed where the run permits it.";
  const ruleLine = (text) => text.split("\n").find((line) => line.startsWith(ban)) ?? "";
  for (const [name, build] of builders) {
    const reviewOnly = ruleLine(build("review-only"));
    expect(reviewOnly, name).toBe(ban + " " + REMOTE_WRITE_ACTIONS);
    expect(reviewOnly, name).not.toContain("wait-checks");
    expect(reviewOnly, name).not.toContain("A status read changes nothing");
    for (const mode of ["work-first", "review-first", null]) {
      expect(ruleLine(build(mode)), name + " " + String(mode)).toBe(
        ban + " " + REMOTE_WRITE_ACTIONS + " " + statusRead,
      );
    }
  }
});

// Usefulness: verifies the testRun rule in review-only keeps the slot and reviewer-turn facts and names no worker turn, while the other modes name worker and reviewer turns, so reverting the testRun mode gate fails (issue #2387).
test("the testRun rule names reviewer turns only in review-only", () => {
  const render = (mode) =>
    resultPrompt({
      result: {
        role: "reviewer",
        status: "ok",
        response: "done",
        testRun: { status: "fail", exitCode: 1, advisory: true },
      },
      stepsUsed: 1,
      maxSteps: 5,
      mode,
    });
  const ruleBlock = (text) => {
    const at = text.indexOf("- This run has a test command");
    expect(at).toBeGreaterThanOrEqual(0);
    const end = text.indexOf("\nYou must NOT write to GitHub", at);
    return text.slice(at, end === -1 ? undefined : end);
  };
  const reviewOnly = ruleBlock(render("review-only"));
  expect(reviewOnly).toContain(
    "  - The command runs inside a test slot, and reviewer turns run a full suite only through the test slot wrapper.",
  );
  expect(reviewOnly).not.toContain("worker");
  for (const mode of ["work-first", "review-first", null]) {
    const other = ruleBlock(render(mode));
    expect(other, String(mode)).toContain(
      "  - The command runs inside a test slot, and worker and reviewer turns run a full suite only through the test slot wrapper.",
    );
  }
});

// Usefulness: verifies a run with no --mode keeps the prompt text it had before the flag existed
// byte for byte, so a run that never asked for a mode gets no changed prompt
// from this flag. The line is pinned verbatim because the PR promises it is
// unchanged (issue #337).
test("a run with no mode keeps the mode-free prompt", () => {
  expect(initialPrompt({ task: "T", maxSteps: 10 })).toContain(
    "- This headless loop chooses its own action order and still applies the completion rule above.",
  );
});

// Usefulness: verifies the headless prompt names the deterministic gate when the
// run is started with --require-accept (issue #234).
test("initialPrompt states the --require-accept gate when enabled", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, requireAccept: true });
  expect(prompt).toContain("--require-accept");
  expect(prompt).toContain("refuses a finish");
  expect(prompt).toContain(
    "the runtime refuses a finish until a reviewer turn reports on the state.",
  );
  expect(prompt).toContain(
    "After a worker turn, that reviewer turn must return a record with verdict accept.",
  );
});

// Usefulness: verifies the headless prompt names the PR gate and tells the parent
// that the runtime resolves the head, so a gated run does not report a compare
// the runtime verifies, and the prompt is unchanged without the flag (issue #293).
test("initialPrompt states the --require-ci gate when enabled", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10, requireCi: 42 });
  expect(prompt).toContain("--require-ci 42");
  expect(prompt).toContain("resolves the PR head");
  expect(initialPrompt({ task: "Implement feature X", maxSteps: 10 })).not.toContain(
    "--require-ci",
  );
});

// Usefulness: pins the exact text the headless prompt adds for a declared run, in
// the two combinations the headless CLI accepts: `--pr` alone, and `--pr` with a
// matching gate. A mismatched gate is a usage error before the prompt is built, so
// the prompt never has to describe a gate the runtime skips. With `--pr` alone the
// declaration block is the only addition, so removing it restores the prompt a run
// without `--pr` gets, which is what keeps that undeclared prompt byte-identical to
// the one before the declaration (#302). With `--pr` and a gate the block is joined
// by the supplied-read clause, the advisory clause, and a reworded gate line, because
// the runtime supplies the status and the reviewer's own read is only a fallback.
// A gate-only run gets the same clauses for the gated PR (#320, #350).
test("the headless prompt adds the declaration rule and nothing else", () => {
  const block = [
    "- This run declares PR #42. Finish it through --require-ci 42 for that same PR.",
    "- The runtime refuses a finish that has no gate, a gate for another PR, or unresolvedCompare. A gate for another PR is not read. A matching gate still applies its own conditions. One refusal names every condition that failed.",
    "- At start, the runtime read the required-check sources of PR #42 once. It refused a run whose repository rulesets were unreadable, for example a private Free-plan repository. The gate refuses every finish of such a run.",
    "- The recovery is to omit --pr and pass --compare-head 42 to the headless command. That command compares the PR head without reading a required-check source. The other recovery is to finish with unresolvedCompare.",
    "- A read that failed for another reason, such as a transport failure, warned and let the run start. The gate can still refuse at finish.",
  ].join("\n");
  const rule =
    "- When the run's declared PR is open and unmerged, and only the maintainer's review and merge remain, that state is the run's delivered state. It does not go into notDone. notDone is none when nothing else is not done. This rule does not change the pending-check or unresolved-compare rules. A pending or failing check still goes into notDone or blocks the finish. An unresolved PR head compare still goes under notDone and open.";
  const supplied =
    " This run names PR #42. The runtime reads the required-check status for that PR head. It supplies it to every reviewer prompt. That status is advisory evidence, in place of the reviewer reading the checks. The reviewer reports it. It keeps its own read as the fallback. It reads the checks itself when the supplied status is unresolved. The --require-ci finish gate re-reads GitHub and enforces the condition. The runtime reports the status it read beside the reviewer result. Compare it with the reviewer checks value.";
  const advisory = " The advisory status read above reports to the reviewer and never enforces.";

  const noGate = initialPrompt({ task: "T", maxSteps: 10 });
  const withPr = initialPrompt({ task: "T", maxSteps: 10, pr: 42 });
  expect(withPr).toContain(`\n${block}\n${rule}\n`);
  expect(withPr.replace(`\n${block}\n${rule}`, "")).toBe(noGate);

  const gated = initialPrompt({ task: "T", maxSteps: 10, requireCi: 42 });
  const withPrAndGate = initialPrompt({ task: "T", maxSteps: 10, pr: 42, requireCi: 42 });
  // A declared run's gate line is reworded, because it now has an advisory read
  // to distinguish from the enforcing one. Matched as a prefix: the line also
  // carries the advisory clause and the pending-check rule that follow it.
  const reworded =
    "- The --require-ci finish gate is the only check read in this run that enforces anything.";
  // The declared prompt carries the block, the supplied-read clause, and the
  // reworded gate line.
  expect(withPrAndGate).toContain(block);
  expect(withPrAndGate.split("\n").some((line) => line.startsWith(reworded))).toBe(true);
  expect(withPrAndGate).toContain(supplied.trim());
  // A gate-only run carries the same clauses, but no declaration block, because
  // the runtime reads the status for the gated PR too.
  expect(gated).not.toContain(block);
  expect(gated.split("\n").some((line) => line.startsWith(reworded))).toBe(true);
  expect(gated).toContain(supplied.trim());
  expect(gated).toContain(advisory);
  // The existing gate line is still what follows, naming the declared PR.
  expect(withPrAndGate).toContain(
    `${block}\n${rule}\n- This run enforces the PR gate (--require-ci 42). The runtime resolves the PR head from the PR number. It refuses a finish until the PR head is the reviewed commit, the reviewed tree is clean, and the PR is not behind its base. It refuses until the PR has no merge conflicts, is not blocked, and every required check passed.`,
  );
});

// Usefulness: verifies the start-read sentence of #1092 appears only for a run whose start made the
// read. A continuation that restored its PR skips the read, so its prompt must not claim one; a
// continuation that declares a new PR makes the read and says so.
test("the start-read sentence is absent from a continued run that restored its PR", () => {
  const sentence = "At start, the runtime read the required-check sources of PR #42";
  const base = { task: "T", maxSteps: 10, pr: 42 };
  expect(initialPrompt(base)).toContain(sentence);
  expect(initialPrompt({ ...base, continued: true })).not.toContain(sentence);
  expect(initialPrompt({ ...base, continued: true, startRead: true })).toContain(sentence);
});

// Usefulness: verifies a run that declares no PR keeps the prompt it sent
// before the PR declaration existed, because the declaration block is the only addition and it is empty
// without `--pr` (#302).
test("initialPrompt adds nothing to a run that declares no PR", () => {
  const prompt = initialPrompt({ task: "T", maxSteps: 10, requireCi: 42 });
  expect(prompt).not.toContain("declares PR");
  expect(prompt).not.toContain("This run declares");
  // The gate block for the same inputs is still present and unchanged.
  expect(prompt).toContain(
    "This run enforces the PR gate (--require-ci 42). The runtime resolves the PR head from the PR number. It refuses a finish until the PR head is the reviewed commit, the reviewed tree is clean, and the PR is not behind its base. It refuses until the PR has no merge conflicts, is not blocked, and every required check passed.",
  );
});

// Usefulness: verifies the rule is keyed on the CLI of the role that reads the
// checks, because the orchestrator and reviewer CLIs are chosen independently,
// so a mixed run is never told that no turn can read them (issue #319).
test("requiredCheckWait reports the rule per orchestrator and reviewer CLI", () => {
  const rule = (orchestratorKind, reviewerKind) =>
    requiredCheckWait({ requireCi: 42, orchestratorKind, reviewerKind });
  expect(rule("claude", "claude")).toBe("wait");
  expect(rule("agy", "opencode")).toBe("wait");
  // The codex read-only sandbox blocks network, so a codex turn cannot read.
  expect(rule("codex", "claude")).toBe("reviewer");
  expect(rule("codex", "codex")).toBe("gate");
  // A copilot turn refuses `role wait-checks` but runs `gh pr checks` (#432 probe),
  // so a copilot orchestrator cannot wait and a copilot reviewer still reads (#495).
  expect(rule("copilot", "claude")).toBe("reviewer");
  expect(rule("copilot", "copilot")).toBe("reviewer");
  expect(rule("copilot", "codex")).toBe("gate");
  expect(rule("claude", "copilot")).toBe("wait");
  expect(rule("muse", "codex")).toBe("wait");
  expect(rule("codex", "muse")).toBe("reviewer");
  expect(rule("codex", "copilot")).toBe("reviewer");
  // An unnamed CLI on either role cannot read the checks.
  expect(rule("codex", null)).toBe("gate");
  expect(requiredCheckWait({ requireCi: null, orchestratorKind: "claude" })).toBeNull();
  // An unnamed CLI renders as a CLI, not as a missing value.
  expect(initialPrompt({ task: "T", maxSteps: 10, requireCi: 42 }).includes("through null")).toBe(
    false,
  );
});

// Usefulness: verifies a --require-ci run states the wait at both points that
// need it, the reviewer dispatch and the finish after a pending check, as two
// rules the parent can act on separately, for every orchestrator CLI whose
// read-only turn can read the checks (issue #319).
test("initialPrompt states the required-check wait at the reviewer and at finish", () => {
  for (const kind of ["claude", "agy", "opencode", "muse"]) {
    const lines = gatedPrompt(kind).split("\n");
    const beforeReviewer = lines.find(
      (line) => /dispatch the reviewer/i.test(line) && /wait/i.test(line),
    );
    const beforeFinish = lines.find(
      (line) => /finish/i.test(line) && /pending/i.test(line) && /wait/i.test(line),
    );
    expect(beforeReviewer, kind).toBeTruthy();
    expect(beforeFinish, kind).toBeTruthy();
    expect(beforeFinish, kind).not.toBe(beforeReviewer);
  }
});

// Usefulness: verifies a copilot orchestrator is not told that its shell has no network or runs in
// a sandbox. Its read-only turn keeps network and only refuses `role wait-checks` (#432 probe,
// #495). The claude reviewer cases set up the reviewer rule. The codex and null reviewer cases set
// up the gate rule. Both rules tell it to run no check read itself.
test.each([
  ["claude", 42],
  ["claude", null],
  ["codex", 42],
  ["codex", null],
  [null, null],
])(
  "a copilot orchestrator with a %s reviewer, pr %s, keeps true limit wording",
  (reviewerKind, pr) => {
    const prompt = initialPrompt({
      task: "T",
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind: "copilot",
      reviewerKind,
      pr,
    });
    const lines = prompt.split("\n");
    const from = lines.findIndex((line) => line.startsWith("- You orchestrate through copilot"));
    expect(from).toBeGreaterThanOrEqual(0);
    // The limit claim sits in the copilot bullet itself, so another role's text cannot satisfy it.
    const own = lines[from];
    expect(own).toContain("keeps shell network");
    expect(own).toContain("refuses agent-loop role wait-checks");
    expect(own).not.toMatch(/copilot\. Its read-only turn cannot reach the network/);
    // The reviewer rule keeps the instruction in the bullet. The gate rule moves it three bullets on.
    const instruction = reviewerKind === "claude" ? own : lines[from + 3];
    expect(instruction).toContain("Do not run gh pr checks");
    expect(prompt).not.toMatch(/gh pr checks 42 --required|--watch/);
    expect(prompt).not.toMatch(/agent-loop role wait-checks --pr/);
  },
);

// Usefulness: verifies a copilot orchestrator in gate mode, in a gate-only run, is told both its
// true limit and the supplied read, and that only the gate enforces, so #495 and #350 do not
// contradict each other. Only the gate branch states the supplied read.
test.each([["codex"], [null]])(
  "a gate-only copilot orchestrator with a %s reviewer states its limit and the supplied read",
  (reviewerKind) => {
    const prompt = initialPrompt({
      task: "T",
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind: "copilot",
      reviewerKind,
      pr: null,
    });
    const lines = prompt.split("\n");
    const from = lines.findIndex((line) => line.startsWith("- You orchestrate through copilot"));
    expect(from).toBeGreaterThanOrEqual(0);
    expect(lines[from]).toContain("refuses agent-loop role wait-checks without approval");
    // The supplied read follows the exception and limit bullets, in the "Do not run gh pr checks" bullet.
    expect(lines[from + 3]).toContain("This run names PR #42");
    expect(lines[from + 3]).toContain("supplies it to every reviewer prompt");
    expect(prompt).toContain(
      "The advisory status read above reports to the reviewer and never enforces",
    );
  },
);

// Usefulness: verifies the reviewer mode for a copilot orchestrator states no supplied read,
// because only the gate branch states it.
test("a copilot orchestrator in reviewer mode states no supplied read", () => {
  const prompt = initialPrompt({
    task: "T",
    maxSteps: 10,
    requireCi: 42,
    orchestratorKind: "copilot",
    reviewerKind: "claude",
    pr: null,
  });
  expect(prompt).not.toMatch(/supplies it to every reviewer prompt/);
});

// Usefulness: verifies the pending-check wait point keeps a pending check out of
// the finish summary, because the --require-ci gate refuses a finish while a
// required check is pending, so the run must wait, re-review, or abort (issue #319).
test("the pending-check wait point does not put a pending check in a finish summary", () => {
  for (const kind of ["claude", "agy", "opencode", "muse"]) {
    const line = gatedPrompt(kind)
      .split("\n")
      .find((entry) => entry.startsWith("- A check still pending after a wait"));
    expect(line, kind).toMatch(/abort/i);
    expect(line, kind).not.toMatch(/notDone/);
  }
});

// Usefulness: verifies the conditional delivered-state rule appears on every PR-declared route and stays out of undeclared and compare-head runs (issue #2080).
test("a PR-declared run keeps a merge-pending pull request out of notDone", () => {
  const worker = { role: "worker", status: "ok", response: "opened PR #42" };
  const declaredRuns = {
    "start --pr": initialPrompt({ task: "T", maxSteps: 10, pr: 42, requireCi: 42 }),
    "restored continuation": initialPrompt({
      task: "T",
      maxSteps: 10,
      requireCi: 42,
      continued: true,
      gateRestored: true,
      declaredPrRule: true,
    }),
    "runtime declaration": resultPrompt({
      result: worker,
      stepsUsed: 1,
      maxSteps: 5,
      declaredPr: 42,
    }),
  };
  for (const prompt of Object.values(declaredRuns)) {
    expectRule(
      prompt,
      /When the run's declared PR is open and unmerged/i,
      /only the maintainer's review and merge remain/i,
      /delivered state/i,
    );
    expect(prompt).not.toContain("every finish gate has passed");
    expect(prompt).toContain(
      "It does not go into notDone. notDone is none when nothing else is not done.",
    );
    expectRule(prompt, /pending or failing check/i, /notDone/i, /blocks the finish/i);
    expectRule(prompt, /unresolved PR head compare/i, /notDone/i, /open/i);
  }
  const undeclaredRuns = {
    "no PR": initialPrompt({ task: "T", maxSteps: 10 }),
    "compare-head only": initialPrompt({ task: "T", maxSteps: 10, compareHead: 42 }),
    "require-ci only": initialPrompt({ task: "T", maxSteps: 10, requireCi: 42 }),
    "undeclared result": resultPrompt({
      result: worker,
      stepsUsed: 1,
      maxSteps: 5,
      undeclaredPr: 42,
    }),
  };
  for (const [name, prompt] of Object.entries(undeclaredRuns)) {
    expect(prompt, name).not.toContain("only the maintainer's review and merge");
  }
});

// Usefulness: verifies every run, even one that declares no PR, maps a deferred item to deferred
// only, so a summary whose notDone restates deferrals is not read as not done (issue #2083).
// Not redundant: the delivered-state test covers only PR-declared runs, and this rule applies to
// every run.
test("a run that declares no PR maps a deferred item to deferred and not to notDone", () => {
  for (const prompt of [
    initialPrompt({ task: "T", maxSteps: 10 }),
    initialPrompt({ task: "T", maxSteps: 10, compareHead: 42 }),
  ]) {
    expectRule(prompt, /records under `?deferred`?/i, /does not also go into notDone/i);
    expectRule(prompt, /task excludes/i, /live or maintainer check/i, /cannot perform/i);
    expectRule(prompt, /nothing else is not done/i, /notDone is none/i);
    expectRule(prompt, /in-scope item/i, /still goes into notDone/i);
  }
  // The delivered-state rule stays conditional, so this rule is not read as a PR-declared one.
  expect(initialPrompt({ task: "T", maxSteps: 10, compareHead: 42 })).not.toContain(
    "only the maintainer's review and merge",
  );
});

// Usefulness: verifies a run whose reviewer CLI keeps read-only network states
// that the reviewer turn is the check read, so a codex orchestrator with a
// networked reviewer is never told that no turn can read the checks (issue #319).
test("a mixed run reads the checks in the reviewer turn", () => {
  const prompt = gatedPrompt("codex", "claude");
  const reviewerRead = prompt
    .split("\n")
    .find((line) => /\bclaude\b/.test(line) && /reviewer/i.test(line) && /read/i.test(line));
  expect(reviewerRead).toBeTruthy();
  expect(prompt).not.toMatch(/no turn in this run can read/i);
  // The orchestrator cannot run the watch in this run.
  expect(prompt).not.toContain("--watch");

  const pending = prompt.split("\n").find((line) => /pending/i.test(line) && /abort/i.test(line));
  expect(pending).toBeTruthy();
  expect(pending).not.toMatch(/notDone/);
});

// Usefulness: verifies a run where neither role CLI keeps read-only network
// names the runtime gate as the only check read, and states that a gate refusal
// charges no step while the reviewer dispatch that corrects it does (issue #319).
test("a run with no read-only network on either role names the gate as the only check read", () => {
  const prompt = gatedPrompt("codex", "codex");
  const lines = prompt.split("\n");
  const cannotWait = lines.find((line) => /cannot wait/i.test(line));
  expect(cannotWait).toMatch(/codex/);
  expect(cannotWait).not.toMatch(/--watch/);
  expect(prompt).not.toMatch(/reviewer turn reads/i);

  const gateIndex = lines.findIndex(
    (line) => /--require-ci/.test(line) && /only check read/i.test(line),
  );
  const gateLine = lines[gateIndex];
  // The pending-check rule follows as its own nested item.
  const gateBlock = lines.slice(gateIndex, gateIndex + 2).join(" ");
  expect(gateBlock).toMatch(/refusal[^.]*no step/i);
  expect(gateBlock).toMatch(/reviewer dispatch[^.]*step/i);
  expect(gateBlock).toMatch(/abort/i);
  expect(gateLine).not.toMatch(/notDone/);
});

// Usefulness: verifies the wait rule follows the orchestrator CLI alone, because
// the orchestrator does the read when it can, whatever the reviewer CLI is
// (issue #319).
test("the wait rule does not depend on the reviewer CLI", () => {
  expect(gatedPrompt("claude", "codex")).toBe(gatedPrompt("claude", "claude"));
});

// Usefulness: verifies the prompt states the check status read as the one named
// exception to the orchestrator role rule, so the shell wait is inside the
// contract instead of against it (issue #319).
test("initialPrompt states the status read as the exception to the role rule", () => {
  const prompt = gatedPrompt("claude");
  const roleLine = prompt.split("\n").find((line) => /agent CLIs|background processes/i.test(line));
  expect(roleLine).toBeTruthy();
  // The negation stays with the action, so "must run" cannot stand in for "must
  // NOT run".
  expect(roleLine).toMatch(
    /must NOT (?:edit files[^.]{0,80}and you must NOT )?run agent CLIs or background processes/i,
  );
  expect(roleLine).toMatch(/exception/i);
  expect(roleLine).toMatch(/check status/i);
});

// Usefulness: verifies the wait rule states the turn cost, because a headless
// orchestrator turn that outlasts the per-invocation timeout ends the run instead
// of returning an action (issue #319).
test("initialPrompt states that a wait can end the run at the turn timeout", () => {
  const prompt = gatedPrompt("claude");
  expect(prompt).toMatch(/--timeout/);
  expect(prompt).toMatch(/exit 1/);
});

// Usefulness: verifies a turn that fits one wait keeps the single-read rule (issue #348).
test("the headless wait names the timedOut outcome as a pending check", () => {
  const base = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    timeout: 600,
  });
  const of = (outcome) => withOutcome(base, outcome).replace(/\s+/g, " ");
  expect(of("timeout")).toMatch(/"timedOut": true[^.]*pending/i);
  expect(of("timeout")).toMatch(/do not wait again in the same turn/i);
  expect(of("noRequiredChecks")).toContain("run the wait-checks --all command");
  expect(of("noRequiredChecks")).toContain("Run the --all command once.");
  expect(of("refusal")).toContain(
    "Run the --all command that the prompt names, as for noRequiredChecks.",
  );
  expect(withEveryOutcome(base)).not.toContain("Run the same command again for up to");
});

// Usefulness: verifies the wait budget derives from half the turn: five waits at 3600, two at 1220, one at 1219 (issue #2137).
test("headlessWaitCount fits the waits in half the turn timeout", () => {
  expect(headlessWaitCount(3600)).toBe(5);
  expect(headlessWaitCount(1220)).toBe(2);
  expect(headlessWaitCount(1219)).toBe(1);
  expect(headlessWaitCount(8)).toBeNull();
});

// Usefulness: verifies the gated prompt repeats any timedOut wait and names the total bound and stops (issue #2137).
test("the default headless prompt repeats any timedOut wait up to its total bound", () => {
  const base = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    requireCi: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
    timeout: 3600,
  });
  const prompt = withOutcome(base, "timeout").replace(/\s+/g, " ");
  expect(prompt).toContain(
    '"timedOut": true is a completed read that is never a pass, whatever its "checks" list holds.',
  );
  expect(prompt).toContain(
    "Run the same command again for up to 5 waits and 1500 seconds in total.",
  );
  expect(prompt).toContain(
    "The count and the total bound cover every wait of the turn, the required wait and any --all wait.",
  );
  expect(prompt).toContain(
    "Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait.",
  );
  expect(prompt).toContain(
    'Stop too at "childExitUnconfirmed": true when the earlier gh process stays unsettled.',
  );
  expect(prompt).toContain(
    'Stop when a result names a non-null "head" that differs from the target head. The target head is the latest worker result head, or the reviewed head before any worker turn.',
  );
  expect(prompt).toContain(
    'After the last allowed wait, name each still pending check, optional checks included, and each name in "awaiting" in notDone.',
  );
  expect(prompt).toContain(
    "When the timeout holds with no pending check entry, name the timed-out wait in notDone.",
  );
  expect(withOutcome(base, "noRequiredChecks")).toContain(
    'Repeat that --all command on a "timedOut": true result',
  );
  const every = withEveryOutcome(base).replace(/\s+/g, " ");
  expect(every).not.toContain("once with --all added");
  expect(every).not.toContain(
    '"timedOut": true means the bound was reached with a required check still pending',
  );
  expect(every).not.toContain("Do not wait again in the same turn");
});

// Usefulness: verifies the compare-head and undeclared-PR waits retry and name the final pending case (issue #2137).
test("the compare-head and undeclared-PR waits repeat to the total bound", () => {
  const base = {
    task: "Implement feature X",
    maxSteps: 10,
    compareHead: 42,
    orchestratorKind: "claude",
    reviewerKind: "claude",
  };
  const prompt = withOutcome(initialPrompt({ ...base, timeout: 3600 }), "timeout").replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain(
    '"timedOut": true is a completed read that is never a pass, whatever its "checks" list holds.',
  );
  expect(prompt).toContain(
    "Run the same command again for up to 5 waits and 1500 seconds in total.",
  );
  expect(prompt).toContain(
    "The count and the total bound cover every wait of the turn, the required wait and any --all wait.",
  );
  expect(prompt).toContain(
    "Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait.",
  );
  expect(prompt).toContain(
    'Stop too at "childExitUnconfirmed": true when the earlier gh process stays unsettled.',
  );
  expect(prompt).toContain(
    'Stop when a result names a non-null "head" that differs from the target head. The target head is the reviewed head.',
  );
  expect(prompt).toContain(
    'After the last allowed wait, name each still pending check, optional checks included, and each name in "awaiting" in notDone.',
  );
  expect(prompt).toContain(
    "When the timeout holds with no pending check entry, name the timed-out wait in notDone.",
  );
  const single = withEveryOutcome(initialPrompt({ ...base, timeout: 600 })).replace(/\s+/g, " ");
  expect(single).not.toContain("Run the same command again for up to");

  const undeclared = withOutcome(
    resultPrompt({
      result: { role: "worker", status: "ok", response: "opened PR #42" },
      stepsUsed: 1,
      maxSteps: 5,
      undeclaredPr: 42,
      orchestratorKind: "claude",
      timeout: 3600,
    }),
    "timeout",
  ).replace(/\s+/g, " ");
  expect(undeclared).toContain(
    "Run the same command again for up to 5 waits and 1500 seconds in total.",
  );
  expect(undeclared).toContain(
    'After the last allowed wait, name each still pending check, optional checks included, and each name in "awaiting" in notDone.',
  );
  expect(undeclared).toContain(
    "When the timeout holds with no pending check entry, name the timed-out wait in notDone.",
  );
});

// Usefulness: verifies the repeated-wait rule renders and meets sentence limits under both shell forms (issue #2137).
test("the repeated wait renders within sentence limits under both command forms", () => {
  for (const platform of ["linux", "win32"]) {
    const cwd = platform === "win32" ? "C:\\repo\\tree" : "/repo/tree";
    const execPath =
      platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node";
    const cliPath =
      platform === "win32" ? "C:\\repo\\agent-loop\\src\\cli.mjs" : "/repo/agent-loop/src/cli.mjs";
    const waitCommand = waitChecksCommand({ execPath, cliPath, cwd, platform });
    expect(waitCommand).not.toBeNull();
    const first = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      timeout: 3600,
      cwd,
      waitCommand,
    });
    const raw = withEveryOutcome(first);
    const prompt = raw.replace(/\s+/g, " ");
    expect(prompt).toContain(
      "Run the same command again for up to 5 waits and 1500 seconds in total.",
    );
    expect(prompt).toContain("any --all wait");
    expect(prompt).toContain("another head");
    expect(prompt).toContain("the last allowed wait");
    expect(prompt).toContain("each name in");
    expect(prompt).toContain("target head");
    // The wait rules of the first prompt and each outcome rule, without the moved flaky-check rule.
    const newLines = raw
      .slice(first.length)
      .split("\n")
      .filter(
        (line) => line !== "" && !line.startsWith("- A required check") && !line.startsWith("  - "),
      )
      .map((line) => line.trim());
    expect(newLines.length).toBeGreaterThan(0);
    for (const line of newLines) {
      const sentences = line
        .replace(/^-\s+/, "")
        .split(/(?<=[.!?])\s+/)
        .filter(Boolean);
      expect(sentences.length).toBeLessThanOrEqual(6);
      for (const sentence of sentences) {
        expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(25);
      }
    }
  }
});

// Usefulness: verifies a null wait command renders no-wait text at every wait count (issue #2137).
test("a null wait command renders the no-wait text at every wait count", () => {
  for (const timeout of [600, 3600]) {
    const waiting = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      requireCi: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      timeout,
      waitCommand: null,
    });
    expect(waiting).toContain("You cannot wait for the required checks in this run.");
    expect(waiting).not.toContain("Run the same command again for up to");
    for (const orchestratorKind of ["codex", "copilot"]) {
      const prompt = initialPrompt({
        task: "Implement feature X",
        maxSteps: 10,
        requireCi: 42,
        orchestratorKind,
        reviewerKind: "codex",
        timeout,
        waitCommand: null,
      });
      expect(prompt).toContain("--require-ci finish gate is the only check read");
      expect(prompt).not.toContain("Run the same command again for up to");
    }
  }
});

// Usefulness: verifies a null wait command renders the compare-head no-wait text (issue #2137).
test("a null wait command renders the compare-head no-wait text", () => {
  for (const timeout of [600, 3600]) {
    const prompt = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      compareHead: 42,
      orchestratorKind: "claude",
      reviewerKind: "claude",
      timeout,
      waitCommand: null,
    });
    expect(prompt).toContain("This run cannot wait for the checks.");
    expect(prompt).not.toContain("Run the same command again for up to");
  }
});

// Usefulness: verifies the status-read exception covers the wait command as well
// as `gh pr checks`, so the bounded wait is inside the role rule (issue #348).
test("the status-read exception covers the wait-checks command", () => {
  const exception = gatedPrompt("claude")
    .split("\n")
    .find((line) => /excepts one read/i.test(line));
  expect(exception).toMatch(/wait-checks/);
});

// Usefulness: verifies the headless prompt forbids a remote write and keeps the
// `role wait-checks` status read allowed as not a write, so the rule never blocks
// the bounded wait (issue #422).
test("the headless prompt forbids a remote write and keeps the wait-checks read allowed", () => {
  const prompt = gatedPrompt("claude").replace(/\s+/g, " ");
  expect(prompt).toContain("You must NOT write to GitHub or any remote");
  expect(prompt).toContain(
    "A status read changes nothing, so it is not a write, and agent-loop role wait-checks stays allowed",
  );
  expect(prompt).toContain(
    "not an edit, and not a remote write. Agent-loop role wait-checks is the only command it covers",
  );
  expect(prompt).toMatch(/role wait-checks --cwd/);
  expect(prompt).not.toMatch(/do not run agent-loop role wait-checks/i);
});

// Usefulness: verifies a run with no PR gate carries the rule too (issue #422).
test("the headless prompt forbids a remote write without a PR gate", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expect(prompt).toContain("You must NOT write to GitHub or any remote");
});

// Usefulness: verifies refusalPrompt carries the refusal reason and the supported
// actions, so the orchestrator can recover with a reviewer turn (issue #234).
test("refusalPrompt states the reason and the supported actions", () => {
  const prompt = refusalPrompt("Finish refused: no reviewer accept.");
  expect(prompt).toContain("Finish refused: no reviewer accept.");
  expect(prompt).toContain("Supported actions: run_worker, run_reviewer, finish, abort.");
});

// Usefulness: verifies resultPrompt produces expected formatted payload for ok result.
test("resultPrompt produces expected prompt for ok result", () => {
  const prompt = resultPrompt({
    result: { role: "worker", status: "ok", response: "all done" },
    stepsUsed: 2,
    maxSteps: 5,
  });
  expect(prompt).toContain('"role":"worker"');
  expect(prompt).toContain('"status":"ok"');
  expect(prompt).toContain('"raw":"all done"');
  expect(prompt).not.toContain('"response"');
  expect(prompt).toContain('"stepsUsed":2');
  expect(prompt).toContain('"stepsRemaining":3');
});

// Usefulness: verifies resultPrompt produces expected formatted payload for error result.
test("resultPrompt produces expected prompt for error result", () => {
  const prompt = resultPrompt({
    result: { role: "reviewer", status: "error", error: "timed out" },
    stepsUsed: 1,
    maxSteps: 1,
  });
  expect(prompt).toContain('"role":"reviewer"');
  expect(prompt).toContain('"status":"error"');
  expect(prompt).toContain('"error":"timed out"');
  expect(prompt).toContain('"stepsRemaining":0');
});

// Usefulness: verifies repairPrompt states the error and formats the repair request.
test("repairPrompt produces expected repair prompt", () => {
  const prompt = repairPrompt("Unsupported action: foo");
  expect(prompt).toContain("Unsupported action: foo");
  expect(prompt).toContain('{"action": "run_worker", "prompt": "<string>"}');
});

// Usefulness: verifies the repair format shows both the plain finish object and
// the marked finish object, with unresolvedCompare inside the object, so a
// repaired verified finish is not copied from the marked form (issue #266).
test("repairPrompt shows both finish forms with unresolvedCompare inside the object", () => {
  const prompt = repairPrompt("finish unresolvedCompare must be a boolean.");
  expect(prompt).toContain(
    '3. {"action": "finish", "summary": {"changed": "<string>", "verified": "<string>", "deferred": "<string>", "notDone": "<string>", "open": "<string>", "notes": "<string>"}}\nFor an unresolved PR-head compare, add the marker inside the same object:',
  );
  expect(prompt).toContain(
    '{"action": "finish", "summary": {"changed": "<string>", "verified": "<string>", "deferred": "<string>", "notDone": "<string>", "open": "<string>", "notes": "<string>"}, "unresolvedCompare": true}',
  );
});

// Usefulness: verifies the first prompt matches the locked and no-lock worker body rules with no shell command.
test("initialPrompt matches the locked and no-lock body rules without a shell command", () => {
  const startMarker = "\n- A worker that edits ";
  const bodyRule = (prompt) => {
    const start = prompt.indexOf(startMarker);
    expect(start, "the headless prompt renders the body rule bullet").toBeGreaterThanOrEqual(0);
    const next = prompt.indexOf("\n- ", start + startMarker.length);
    return prompt.slice(start, next === -1 ? undefined : next).replace(/\s+/g, " ");
  };
  const lockedPrompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    bodyLock: bodyLockCommandForms({
      execPath: "/opt/node",
      cliPath: "/opt/agent-loop/src/cli.mjs",
      platform: "linux",
    }),
  });
  const locked = bodyRule(lockedPrompt);
  expectRule(
    locked,
    /shared issue or pull request/i,
    /body-lock for each read, replace, or append call/i,
  );
  expectRule(locked, /each body-lock call takes the lock/i, /repository and number/i);
  expectRule(locked, /each body-lock call takes the lock/i, /for itself/i);
  expectRule(locked, /`--replace` refuses when the live body differs from the first file/i);
  expectRule(locked, /worker prompt/i, /body-lock read, replace, and append forms/i);
  expectRule(locked, /same-machine limit/i);
  expect(locked).not.toMatch(/read-write-read/i);
  expect(locked).not.toMatch(/no lock is taken/i);
  expect(locked).not.toMatch(/cannot render/i);

  const fallbackPrompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    bodyLock: bodyLockCommandForms({
      execPath: "/opt/node",
      cliPath: "/opt/agent-loop/100%/src/cli.mjs",
      platform: "linux",
    }),
  });
  const fallback = bodyRule(fallbackPrompt);
  expectRule(fallback, /read-write-read/i);
  expectRule(fallback, /cannot render/i, /no lock is taken/i);
  expectRule(fallback, /append-only edit/i, /same read-write-read path/i);
  expectRule(fallback, /concurrent writer/i, /still drop a line/i);
  expectRule(fallback, /worker prompt/i, /restore/i);
  expect(fallback).not.toMatch(/body-lock for each read/i);
  expect(fallback).not.toMatch(/body-lock read, replace, and append forms/i);
  expect(fallback).not.toMatch(/append form/i);

  for (const prompt of [lockedPrompt, fallbackPrompt]) {
    for (const forbidden of [
      "gh issue edit",
      "gh pr edit",
      "wc -c",
      "node -e",
      "gh pr view",
      "gh issue view",
      "--body-file",
      "--append",
      "body-lock --repo",
      "git push",
      "git commit",
      "git status",
      "git add",
      "git diff",
      "git worktree",
      "2>/dev/null",
      "2>nul",
      "$?",
      "%ERRORLEVEL%",
      "$LASTEXITCODE",
    ]) {
      expect(prompt, forbidden).not.toContain(forbidden);
    }
  }
});

// Usefulness: issue #2723 — the rendered worker prompt names the new forms, and the fallback keeps shell steps.
test("the worker prompt carries the body-lock forms and the fallback edit steps", () => {
  const options = {
    execPath: "/opt/node/bin/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  };
  const rawWorker = workerPrompt("do the task", true, null, options, null, { pr: 42 });
  const worker = rawWorker.replace(/\s+/g, " ");
  const sliceStart = rawWorker.indexOf("Run the whole edit of a shared issue");
  expect(sliceStart, "the worker prompt renders no body-lock rule slice").toBeGreaterThanOrEqual(0);
  const sliceEnd = rawWorker.indexOf("Before an edit that is not append-only", sliceStart);
  expect(sliceEnd, "the body-lock rule slice has no end").toBeGreaterThan(sliceStart);
  const ruleSlice = rawWorker.slice(sliceStart, sliceEnd).replace(/\s+/g, " ");
  expect(worker).toContain('"/opt/node/bin/node" "/opt/agent-loop/src/cli.mjs" body-lock --repo');
  expect(ruleSlice).toContain("--read <file>");
  expect(ruleSlice).toContain("--replace <first file> <edited file>");
  expect(ruleSlice).toContain("--append-file <path>");
  expect(ruleSlice).not.toContain("--append <line>");
  expect(worker).not.toContain("gh pr view <pr> --repo <owner>/<repo> --json body");
  expect(worker).not.toContain("wc -c < <file>");
  expect(worker).not.toContain("body-diff");
  expect(worker).not.toContain("node -e");
  const fallback = workerPrompt("do the task", true, null, { cliPath: 'C:/bad"cli.mjs' }, null, {
    pr: 42,
  }).replace(/\s+/g, " ");
  expect(fallback).toContain("gh pr view <pr> --repo <owner>/<repo> --json body");
  expect(fallback).toContain("wc -c < <file>");
  expect(fallback).toContain("body-diff");
  expect(fallback).not.toContain("node -e");
  expect(fallback).toContain("gh pr edit <pr> --repo <owner>/<repo> --body-file <file>");
  expectRule(fallback, /Read the body back to a second file/i, /byte counts/i);
  expectRule(fallback, /restore/i, /first read/i, /re-read/i);
});

// Usefulness: verifies a run that declares its PR is told the runtime supplies
// the required-check status, so an orchestrator whose own turn and whose
// reviewer both block the network is not left to expect a reviewer read that
// cannot happen (issue #320).
test("a declared PR states that the runtime supplies the required-check status", () => {
  const prompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  });
  const supplied = prompt
    .split("\n")
    .find((line) => /suppl(y|ies) it to every reviewer/i.test(line));
  expect(supplied).toBeTruthy();
  expect(supplied).toMatch(/42/);
  // The rule that tells the reviewer to report the status without reading again
  // is the reviewer prompt's, not the orchestrator's.
  expect(supplied).toMatch(/reads the required-check status/i);
});

// Usefulness: issue #2723 — the rendered worker prompt checks printed lines after the command.
test("the worker prompt checks printed lines after the command", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, { pr: 42 }).replace(/\s+/g, " ");
  expectRule(prompt, /printed lines/i, /after the command/i);
  expectRule(prompt, /line outside the target changed/i, /read the body again/i);
  expectRule(prompt, /line outside the target changed/i, /new replace call/i);
  expectRule(prompt, /only the target lines/i, /edited file/i);
  expect(prompt).not.toContain("body-diff");
  expect(prompt).not.toContain("node -e");
  const fallback = workerPrompt("do the task", true, null, { cliPath: 'C:/bad"cli.mjs' }, null, {
    pr: 42,
  }).replace(/\s+/g, " ");
  expectRule(fallback, /before the write/i, /first read/i, /edited file/i);
  expectRule(fallback, /line endings included/i, /before the write/i);
  expectRule(fallback, /only the target lines differ/i, /before the write/i);
  expectNoNegation(fallback, /first read/i);
  expectNoNegation(fallback, /only the target lines differ/i);
  expect(fallback).toContain("body-diff");
  expect(fallback).not.toContain("node -e");
});

// Usefulness: verifies a gate-only run states the supplied status for the gated PR,
// because the runtime reads it there and a sandboxed reviewer cannot (issue #350).
test("a gate-only run states the supplied status for the gated PR", () => {
  expect(gatedPrompt("codex", "codex")).toMatch(/names PR #42.*supplies it to every reviewer/i);
});

// Usefulness: verifies the headless prompt does not tell the orchestrator that no
// reviewer turn will read the checks in a run that declares its PR, because the
// runtime supplies the status and the reviewer keeps its own read as the
// fallback, so the two statements in one line would otherwise contradict each
// other (issue #320 review, second round).
test("a declared PR does not contradict itself about who reads the checks", () => {
  const line = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  })
    .split("\n")
    .find((text) => /supplies it to every reviewer prompt/.test(text));
  expect(line).toBeTruthy();
  // The fallback is a real read the reviewer may make, so the prompt must not
  // also tell the orchestrator not to expect a reviewer read.
  expect(line).not.toMatch(/do not expect a reviewer turn to read the checks/);
});

// Usefulness: verifies a line that calls the finish gate the only check read is
// qualified for the advisory runtime read, because the same prompt states that
// the runtime supplies the status to the reviewer. Without the qualification the
// two statements contradict each other: one says the runtime reads the checks
// and supplies the status, the other says nothing else reads them
// (issue #320 review, fourth round).
test("a line calling the gate the only check read names the advisory runtime read", () => {
  for (const [label, text] of [
    ["headless prompt", declaredBothBlocked()],
    ["interactive instructions", null],
  ]) {
    if (text === null) continue;
    for (const line of text.split("\n")) {
      if (!/only check read/i.test(line)) continue;
      // The line must scope the claim to the reads that enforce, and must not
      // leave the advisory read unmentioned.
      expect(line, label).toMatch(/enforc/i);
      expect(line, label).toMatch(/advisory/i);
    }
  }
});

// A declared-PR, gated run in which neither role CLI reaches the network: the
// case where the prompt both supplies the status and names the gate.
const declaredBothBlocked = () =>
  initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    pr: 42,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  });

// Usefulness: verifies a run with no PR and no gate is not told the runtime supplied
// a status read, because the runtime makes no read there, so the prompt would
// describe a read that never happens (issues #320, #350).
test("a run with no PR and no gate claims no supplied status read", () => {
  const prompt = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    orchestratorKind: "codex",
    reviewerKind: "codex",
  });
  expect(prompt).not.toMatch(/supplies it to every reviewer prompt/);
  expect(prompt).not.toMatch(/advisory status read/);
});

// Usefulness: verifies the declared-PR prompt keeps its supplied-read statement,
// so the conditional did not drop the rule from the run that does get the read
// (issue #320 review, fifth round).
test("a declared PR keeps its supplied status read statement", () => {
  const prompt = declaredBothBlocked();
  expect(prompt).toMatch(/supplies it to every reviewer prompt/);
  expect(prompt).toMatch(/advisory status read/);
});

// A reviewer result as `runLoop` hands it to `resultPrompt`, with the
// runtime-read status a declared-PR run attaches.
const REVIEWER_RESULT_WITH_CHECKS = {
  role: "reviewer",
  status: "ok",
  response: "Conclusion: ok\nWhy: tests\nBlockers: none\nChecks: npm test",
  reviewed: { head: "abc", clean: true, exact: true, digest: "d" },
  prChecks: {
    pr: 42,
    head: "def",
    status: "failing",
    checks: ["ci (macos-latest)"],
    summary: "failing required checks on PR head def: ci (macos-latest)",
    advisory: true,
  },
};

// Usefulness: verifies the headless orchestrator receives the runtime-read status
// in the rendered reviewer result, because the comparison the parent makes between
// that status and the reviewer Checks line needs both in the same prompt, and
// `resultPrompt` was the only place the result was rendered
// (issue #320 review, sixth round).
test("the result prompt carries the runtime-read required-check status", () => {
  const prompt = resultPrompt({
    result: REVIEWER_RESULT_WITH_CHECKS,
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(prompt).toMatch(/"prChecks"/);
  expect(prompt).toMatch(/"failing"/);
  // The head the status describes, so a parent can tell which commit it covers.
  // Assert it inside the rendered prChecks object, because the reviewed head
  // elsewhere in the prompt must not satisfy this assertion.
  const prChecks = prompt.match(/"prChecks":(\{[^}]*\})/);
  expect(prChecks).not.toBeNull();
  expect(prChecks[1]).toMatch(/"head":"def"/);
});

// Usefulness: verifies a worker result carries no status field, because only a
// reviewer turn reads the checks and an invented field on a worker result would
// read as a check status that was never read (issue #320 review, sixth round).
test("the result prompt carries no check status without one on the result", () => {
  const prompt = resultPrompt({
    result: { role: "worker", status: "ok", response: "done" },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(prompt).not.toMatch(/prChecks/);
});

// Usefulness: a continued run tells the orchestrator that its budget is new and
// that no reviewer accept carries over, and a fresh run's prompt states neither (#362).
describe("continued run prompt", () => {
  const base = { task: "t", maxSteps: 3 };

  // Usefulness: verifies a continued run's prompt states that no reviewer accept carries over,
  // while a fresh run states no continuation.
  test("states the reset only when the run is continued", () => {
    expect(initialPrompt({ ...base, continued: true })).toContain(
      "The runtime carries over no reviewer accept",
    );
    expect(initialPrompt(base)).not.toContain("continues an earlier run");
    expect(initialPrompt({ ...base, continued: false })).toBe(initialPrompt(base));
  });

  // Usefulness: a restored gate must not be described as a reset, or the orchestrator would
  // dispatch a reviewer the runtime no longer requires (#393).
  test("states the restore instead of the reset when the gate was restored", () => {
    const prompt = initialPrompt({ ...base, continued: true, gateRestored: true });
    expect(prompt).toContain(
      "The work tree is the state that run last reviewed, so the runtime restored its completion gate state. If its last reviewer turn accepted, that accept counts until a worker turn or state change: a finish needs no new reviewer turn.",
    );
    expect(prompt).not.toContain("carries over no reviewer accept");
  });
});

// Usefulness: verifies the headless orchestrator sees the test result beside the
// reviewer response, and a worker result carries none, so the comparison with the
// reviewer Checks line has both in one prompt (issue #420, ADR 0017).
test("the result prompt carries the runtime-run test result only when the result has one", () => {
  const withRun = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "Verdict: accept",
      testRun: { status: "fail", exitCode: 1, advisory: true },
    },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(withRun).toMatch(/"testRun"/);
  expect(withRun).toMatch(/"exitCode":1/);
  const without = resultPrompt({
    result: { role: "worker", status: "ok", response: "done" },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(without).not.toMatch(/testRun/);
});

// Usefulness: verifies the headless result prompt omits a passing tail and keeps every other status tail (issue #2333).
test("the result prompt omits a passing test tail and keeps every other test tail", () => {
  const resultFor = (testRun) => ({
    role: "reviewer",
    status: "ok",
    response: "Verdict: accept",
    testRun,
  });
  const base = {
    command: "pnpm test",
    workTreeChanged: true,
    changedPaths: ["a.txt"],
    changedCount: 1,
  };
  const passing = resultPrompt({
    result: resultFor({
      ...base,
      status: "pass",
      exitCode: 0,
      summary: "exit 0",
      tail: "PASS tail marker 2333",
    }),
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(passing).toMatch(/"command":\s*"pnpm test"/);
  expect(passing).toMatch(/"summary":\s*"exit 0"/);
  expect(passing).toMatch(/"workTreeChanged":\s*true/);
  expect(passing).toMatch(/"changedPaths":\s*\[\s*"a\.txt"/);
  expect(passing).not.toContain("PASS tail marker 2333");
  expect(passing).not.toMatch(/"tail"/);
  for (const [status, exitCode] of [
    ["fail", 1],
    ["timed-out", null],
    ["canceled", null],
    ["slot-timeout", null],
    ["error", null],
  ]) {
    const kept = resultPrompt({
      result: resultFor({
        ...base,
        status,
        exitCode,
        summary: status,
        tail: `tail-${status}-2333`,
      }),
      stepsUsed: 1,
      maxSteps: 5,
    });
    expect(kept, status).toContain(`tail-${status}-2333`);
    expect(kept, status).toContain('"tail"');
  }
});

// Usefulness: verifies the initial prompt omits test command rules and a result with testRun carries them (issue #420).
test("the initial prompt omits the test command rules and a result with testRun carries them", () => {
  const base = { task: "t", maxSteps: 5 };
  expect(initialPrompt(base)).toBe(initialPrompt({ ...base, testCmd: false }));
  const prompt = initialPrompt({ ...base, testCmd: true });
  expect(prompt).not.toContain("--test-cmd");
  expect(prompt).not.toContain("testRun");
  const without = resultPrompt({
    result: { role: "reviewer", status: "ok", response: "done" },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(without).not.toContain("This run has a test command");
  const withRun = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: "done",
      testRun: { status: "timed-out", advisory: true },
    },
    stepsUsed: 1,
    maxSteps: 5,
  });
  expect(withRun).toContain("This run has a test command (--test-cmd).");
  expect(withRun).toContain("A status of timed-out is neither a pass nor a failure.");
  expect(withRun).toContain("A status of slot-timeout means that the command did not run");
});

// Usefulness: verifies the initial prompt states the actual Codex reviewer mode, and no mode for a
// run that names none (a reviewer that is not Codex), so the prompt never describes a sandbox that
// the run does not have (ADR 0038).
test.each([
  ["none", /no sandbox/, /read-only sandbox|workspace-write/],
  ["read-only", /read-only sandbox/, /no sandbox|workspace-write/],
  ["workspace-write", /workspace-write sandbox/, /no sandbox|read-only sandbox/],
])("the initial prompt states the %s reviewer mode", (reviewerSandbox, has, lacks) => {
  const prompt = initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox });
  expect(prompt).toMatch(has);
  expect(prompt).not.toMatch(lacks);
  expect(prompt).toContain("Your own turns stay read-only");
  expect(prompt).toContain("halts the run");
  // Usefulness: verifies the file-change scope reads the same in every mode (issue #837), so an
  // orchestrator never tells a reviewer to skip a test run that writes only ignored output.
  expect(prompt).toContain(
    "The reviewer still must not change a tracked file or an unignored untracked file, including a cache file. The reviewer must not change Git state or write to a remote.",
  );
  expect(prompt).toContain(
    "A test run is allowed when every write goes to an ignored path or to a temporary file outside the repository.",
  );
  expect(prompt).not.toContain("must not change files");
});

// Usefulness: verifies a run with no --reviewer-sandbox names no reviewer mode, so the prompt
// never claims a sandbox the run did not select.
test("the initial prompt names no reviewer mode when the run has none", () => {
  const base = { task: "t", maxSteps: 5 };
  expect(initialPrompt(base)).toBe(initialPrompt({ ...base, reviewerSandbox: null }));
  expect(initialPrompt(base)).not.toMatch(/no sandbox|read-only sandbox|workspace-write/);
});

// Usefulness: verifies the required-check rule for a Codex reviewer per mode (ADR 0038): no sandbox
// keeps shell network, so a non-waiting orchestrator gets the reviewer rule, a waiting one still
// waits, and either sandboxed mode, or no mode named, stays on the gate rule.
test.each([
  ["codex", "none", "reviewer"],
  ["copilot", "none", "reviewer"],
  [null, "none", "reviewer"],
  ["claude", "none", "wait"],
  ["agy", "read-only", "wait"],
  ["opencode", "workspace-write", "wait"],
  ["codex", "read-only", "gate"],
  ["codex", "workspace-write", "gate"],
  ["codex", null, "gate"],
])(
  "requiredCheckWait for a %s orchestrator and a codex reviewer in mode %s is %s",
  (orchestratorKind, reviewerSandbox, expected) => {
    expect(
      requiredCheckWait({
        requireCi: 42,
        orchestratorKind,
        reviewerKind: "codex",
        reviewerSandbox,
      }),
    ).toBe(expected);
  },
);

// Usefulness: verifies the reviewer rule line for a no-sandbox Codex reviewer says it has no
// sandbox, and does not repeat the read-only claim of the reviewers that keep one (ADR 0038).
test("the reviewer-rule line fits a Codex reviewer with no sandbox", () => {
  const prompt = initialPrompt({
    task: "t",
    maxSteps: 5,
    requireCi: 42,
    orchestratorKind: "codex",
    reviewerKind: "codex",
    reviewerSandbox: "none",
  });
  expect(prompt).toContain(
    "The reviewer of this run is codex. Its turn runs with no sandbox and keeps shell network",
  );
  expect(prompt).not.toContain("Its read-only turn keeps shell network");
});

const gated = (extra) => initialPrompt({ task: "t", maxSteps: 5, requireCi: 42, ...extra });

// Usefulness: verifies no denial of network or of a check read stays unqualified in the rendered
// orchestrator prompt, for the default run and the opted-in run, for every gate rule, with and
// without a declared PR, so the prompt never overstates what the Codex sandbox isolates.
describe.each([
  ["no-mode", null],
  ["none", "none"],
  ["read-only", "read-only"],
  ["workspace-write", "workspace-write"],
])("the %s orchestrator prompt qualifies every network denial", (_name, reviewerSandbox) => {
  // Usefulness: verifies every orchestrator, reviewer, and PR combination renders no unqualified
  // network denial, so the prompt never overstates what the sandbox isolates.
  test.each([
    ["codex", "codex", null],
    ["codex", "codex", 42],
    ["codex", "claude", null],
    ["codex", "claude", 42],
    ["copilot", "claude", 42],
    ["copilot", "codex", null],
    ["copilot", "codex", 42],
    ["claude", "codex", null],
    ["claude", "claude", 42],
    [null, null, null],
  ])("%s orchestrator, %s reviewer, pr %s", (orchestratorKind, reviewerKind, pr) => {
    const prompt = gated({ orchestratorKind, reviewerKind, pr, reviewerSandbox });
    expect(unqualifiedDenials(prompt)).toEqual([]);
  });

  // Usefulness: verifies the ungated prompt qualifies every network denial too.
  test("the ungated prompt", () => {
    expect(unqualifiedDenials(initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox }))).toEqual(
      [],
    );
  });
});

// Usefulness: verifies the scan finds the denial wordings it exists for, so a pass means the
// surfaces are clean and not that the detector is blind.
test("the network denial scan flags an unqualified denial and accepts a qualified one", () => {
  for (const bad of [
    "The orchestrator cannot reach a credential or a network itself.",
    "- You orchestrate through codex, whose read-only turn cannot reach the network, so no turn in this run can read the required checks.",
    "The sandbox blocks network access.",
    "A Codex reviewer turn cannot run `gh` either.",
    "Both CLIs block network: no turn in the run can read the required checks.",
  ]) {
    expect(unqualifiedDenials(bad), bad).toHaveLength(1);
  }
  expect(
    unqualifiedDenials(
      "Its shell commands cannot reach the network. That limit covers shell commands only.",
    ),
  ).toEqual([]);
});

// A user execpolicy rule that allows `bash -c`, `sh -c`, or `zsh -c` is an exception to the Codex
// shell network limit. Such a rule ran a shell command outside the sandbox, with network (issue
// #640). The runtime does not prevent that (issue #655). Every runtime prompt sentence that denies
// shell network must carry this exact exception text, within six sentences after the denial.
const USER_RULE_EXCEPTION =
  "A user Codex execpolicy rule that allows `bash -c`, `sh -c`, or `zsh -c` is an exception. That rule can run a shell command with an expansion outside the sandbox, with network. The runtime does not prevent that.";
function denialsWithoutUserRuleException(text) {
  const sentences = sentencesOf(text);
  return sentences.filter(
    (sentence, i) =>
      NETWORK_DENIAL.test(sentence) &&
      !sentences
        .slice(i, i + 6)
        .join(" ")
        .includes(USER_RULE_EXCEPTION),
  );
}

// Usefulness: verifies that the rendered orchestrator prompts and the opted-in reviewer prompt
// carry the user-rule exception after a shell network denial. No role then treats a shell network
// result as impossible (issue #655). The qualification scan above does not check the exception.
describe.each([
  ["no-mode", null],
  ["none", "none"],
  ["read-only", "read-only"],
  ["workspace-write", "workspace-write"],
])("the %s runtime prompts state the user-rule exception", (_name, reviewerSandbox) => {
  // Usefulness: verifies every orchestrator, reviewer, and PR combination states the user-rule
  // exception after a shell network denial.
  test.each([
    ["codex", "codex", null],
    ["codex", "codex", 42],
    ["codex", "claude", 42],
    ["copilot", "codex", 42],
    ["claude", "codex", null],
    [null, null, null],
  ])("%s orchestrator, %s reviewer, pr %s", (orchestratorKind, reviewerKind, pr) => {
    const prompt = gated({ orchestratorKind, reviewerKind, pr, reviewerSandbox });
    expect(denialsWithoutUserRuleException(prompt)).toEqual([]);
  });

  // Usefulness: verifies the ungated prompt states the user-rule exception too.
  test("the ungated prompt", () => {
    expect(
      denialsWithoutUserRuleException(initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox })),
    ).toEqual([]);
  });
});

// Usefulness: verifies that the opted-in reviewer prompt carries the exact user-rule exception
// text (issue #655).
test("the opted-in reviewer prompt states the user-rule exception", () => {
  expect(
    denialsWithoutUserRuleException(
      reviewerPrompt({ prompt: "x", sandboxMode: "workspace-write" }),
    ),
  ).toEqual([]);
  expect(
    reviewerPrompt({ prompt: "x", sandboxMode: "workspace-write" }).replace(/\s+/g, " "),
  ).toContain(USER_RULE_EXCEPTION);
});

// Usefulness: verifies that the exception scan flags a denial with no exception or with a contrary
// one. A pass then means the prompts are clean, not that the detector is blind.
test("the exception scan flags a denial without the user-rule exception", () => {
  expect(
    denialsWithoutUserRuleException("The shell commands that you run have no network access."),
  ).toHaveLength(1);
  expect(
    denialsWithoutUserRuleException(
      `The shell commands have no network access. ${USER_RULE_EXCEPTION}`,
    ),
  ).toEqual([]);
  expect(
    denialsWithoutUserRuleException(
      "The shell commands have no network access. A user Codex execpolicy rule is never an exception.",
    ),
  ).toHaveLength(1);
});

// Usefulness: verifies requirement "a denied shell call shows in the result of the turn" (issue #713) for a headless parent: `resultPrompt` was the only place a child result is rendered, so a dropped field is lost to the orchestrator.
test("the result prompt carries shellDenied only when the result has it", () => {
  const base = { role: "worker", status: "ok", response: "done" };
  const denied = resultPrompt({
    result: { ...base, shellDenied: true },
    stepsUsed: 1,
    maxSteps: 5,
  });
  const clean = resultPrompt({ result: base, stepsUsed: 1, maxSteps: 5 });
  expect(denied).toContain('"shellDenied":true');
  expect(clean).not.toContain("shellDenied");
});

// Usefulness: verifies the headless result prompt carries no raw line-separator character from a
// child response, an error, a test run, or a PR check read, and that the payload stays valid JSON
// that decodes to the original text (issue #761).
test("resultPrompt renders no raw line separator from untrusted result fields", () => {
  const hostile = "a\u{2028}b\u{2029}c\u0085d";
  const prompt = resultPrompt({
    result: {
      role: "reviewer",
      status: "ok",
      response: `Verdict${hostile}`,
      testRun: { command: `cmd${hostile}`, tail: `out${hostile}`, changedPaths: [hostile] },
      prChecks: { pr: 1, summary: `s${hostile}` },
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  for (const raw of ["\u{2028}", "\u{2029}", "\u0085"]) {
    expect(prompt).not.toContain(raw);
  }
  const json = prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}\n\n") + 1);
  const parsed = JSON.parse(json);
  expect(parsed.raw).toBe(`Verdict${hostile}`);
  expect(parsed).not.toHaveProperty("response");
});

// Usefulness: verifies the refusal and repair prompts, which carry text from a child or a parent
// reply, render no raw line separator (issue #761).
test("refusalPrompt and repairPrompt render no raw line separator", () => {
  for (const prompt of [refusalPrompt("no\u{2028}accept\u0085"), repairPrompt("bad\u{2029}json")]) {
    for (const raw of ["\u{2028}", "\u{2029}", "\u0085"]) {
      expect(prompt).not.toContain(raw);
    }
  }
});

// Usefulness: verifies requirement "the envelope names a transient failure" (issue #1012) for a headless parent: `resultPrompt` renders the child result, so a dropped field is lost to the orchestrator.
test("the result prompt carries transient only when the error result has it", () => {
  const base = { role: "reviewer", status: "error", error: "codex exited with code 1." };
  const flagged = resultPrompt({
    result: { ...base, transient: "capacity" },
    stepsUsed: 1,
    maxSteps: 5,
  });
  const plain = resultPrompt({ result: base, stepsUsed: 1, maxSteps: 5 });
  expect(flagged).toContain('"transient":"capacity"');
  expect(plain).not.toContain("transient");
});

// Usefulness: verifies requirement "the headless prompt states the provider safety refusal action"
// (issue #2056, ADR 0148): the result prompt forwards `refusal`, so the headless parent must not
// resend the same prompt and must abort instead of retrying it.
test("the headless result prompt states the provider safety refusal action", () => {
  const base = { task: "t", maxSteps: 3 };
  const prompt = initialPrompt(base);
  expect(prompt).not.toContain('"refusal":"provider-safety"');
  expect(prompt).not.toContain("provider-safety class in the reason");

  const refused = resultPrompt({
    result: {
      role: "reviewer",
      status: "error",
      error: "codex exited with code 1.",
      refusal: "provider-safety",
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(refused).toContain('"refusal":"provider-safety"');
  expectRule(
    refused,
    /provider safety refusal/i,
    /do not resend/i,
    /\babort\b/i,
    /provider-safety class/i,
  );
  const plain = resultPrompt({
    result: { role: "reviewer", status: "error", error: "codex exited with code 1." },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(plain).not.toContain("provider safety refusal ended this turn");
});

// Usefulness: verifies a worker turn with refusedModel gives the headless orchestrator one
// on-demand line not to send the turn again and to abort with the model refusal in the reason,
// with no such line on another turn or in the initial prompt.
test("the headless result prompt states the worker model refusal action", () => {
  const base = { task: "t", maxSteps: 3 };
  const prompt = initialPrompt(base);
  expect(prompt).not.toContain("model refusal");

  const refused = resultPrompt({
    result: {
      role: "worker",
      status: "error",
      error: "opencode exited with code 1: provider.no-route: Model unavailable: p/m",
      refusedModel: "p/m",
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(refused).toContain('"refusedModel":"p/m"');
  expectRule(
    refused,
    /model refusal/i,
    /do not send the turn again/i,
    /\babort\b/i,
    /model refusal in the reason/i,
  );

  const plain = resultPrompt({
    result: { role: "worker", status: "error", error: "worker failed." },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(plain).not.toContain("model refusal");

  const reviewer = resultPrompt({
    result: {
      role: "reviewer",
      status: "error",
      error: "reviewer failed.",
      refusedModel: "p/m",
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(reviewer).not.toContain("worker turn ended with a model refusal");
});

// Usefulness: verifies only a worker no-route result gets the line that limits the repeats to
// two, so a reviewer result or another transient value keeps its bytes.
test("the headless result prompt limits repeats of a worker no-route turn", () => {
  const noRoute = {
    role: "worker",
    status: "error",
    error: "opencode exited with code 1: provider.no-route: Model unavailable: p/m",
    transient: "no-route",
  };
  const prompt = resultPrompt({ result: noRoute, stepsUsed: 1, maxSteps: 3 });
  expect(prompt).toContain('"transient":"no-route"');
  expectRule(
    prompt,
    /no-route/i,
    /at most two times/i,
    /\babort\b/i,
    /no-route failure in the reason/i,
  );

  const reviewer = resultPrompt({
    result: { ...noRoute, role: "reviewer" },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(reviewer).not.toContain("no-route failure in the reason");

  const capacity = resultPrompt({
    result: { ...noRoute, transient: "capacity" },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(capacity).not.toContain("no-route failure in the reason");
});

// Usefulness: verifies the resumed prompt of a stopped worker turn holds no stop rule (ADR 0405).
// It holds no retry line either, because the runtime already stopped for the change.
test("a worker no-route result with a main work tree change gets no retry or stop line", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "error",
      error: "opencode exited with code 1.",
      transient: "no-route",
      mainWorkTreeChanged: [".mcp.json"],
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain('"mainWorkTreeChanged":[".mcp.json"]');
  expect(prompt).not.toContain("stop the run");
  expect(prompt).not.toContain("no-route failure in the reason");
});

// Usefulness: verifies issue #2543: a worker or reviewer quota result carries the field and one
// line not to send the turn again. A main work tree change or an unmarked result gets no line.
test("the headless result prompt states the quota stop action", () => {
  const promptFor = (result) => resultPrompt({ result, stepsUsed: 1, maxSteps: 3 });
  const quota = { status: "error", error: "failed.", quotaExhausted: true };
  for (const role of ["worker", "reviewer"]) {
    const prompt = promptFor({ ...quota, role });
    expect(prompt).toContain('"quotaExhausted":true');
    expectRule(prompt, /quota stop/i, /do not send the turn again/i, /abort/i, /in the reason/i);
    const stopped = promptFor({ ...quota, role, mainWorkTreeChanged: [".mcp.json"] });
    expect(stopped).not.toContain("stop the run");
    expect(stopped).not.toContain("quota stop");
    const plain = promptFor({ ...quota, role, quotaExhausted: undefined });
    expect(plain).not.toContain("quota");
  }
});

// Usefulness: verifies a worker transient result with a dirty work tree gets one line that tells the
// retry prompt to keep the uncommitted edits, so a retry does not discard them (issue #2421).
test("the headless result prompt tells the retry to keep a dirty worker turn's edits", () => {
  const dirty = {
    role: "worker",
    status: "error",
    error: "opencode exited with code 1.",
    transient: "capacity",
    workTree: { head: "1".repeat(40), clean: false },
  };
  const prompt = resultPrompt({ result: dirty, stepsUsed: 1, maxSteps: 3 });
  expectRule(prompt, /git status/, /git diff/, /keep and finish/i, /uncommitted edits/i);

  const excluded = [
    ["a clean work tree", { ...dirty, workTree: { ...dirty.workTree, clean: true } }],
    ["an absent work tree", { ...dirty, workTree: undefined }],
    ["a main work tree change", { ...dirty, mainWorkTreeChanged: [".mcp.json"] }],
    ["a reviewer result", { ...dirty, role: "reviewer" }],
    ["no transient class", { ...dirty, transient: undefined }],
  ];
  for (const [_name, result] of excluded) {
    const other = resultPrompt({ result, stepsUsed: 1, maxSteps: 3 });
    expect(other).not.toContain("uncommitted edits");
  }
});

// Usefulness: verifies a no-route worker result with a dirty work tree gets both the repeat limit and
// the edit-keeping line, so neither rule hides the other.
test("a no-route worker result with a dirty work tree gets both lines", () => {
  const prompt = resultPrompt({
    result: {
      role: "worker",
      status: "error",
      error: "opencode exited with code 1: provider.no-route: Model unavailable: p/m",
      transient: "no-route",
      workTree: { head: "1".repeat(40), clean: false },
    },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(prompt).toContain("at most two times");
  expect(prompt).toContain("uncommitted edits");
});

// Usefulness: verifies a reviewer result prompt keeps its former text byte for byte when it also
// carries refusedModel, so only a worker result gets the refusedModel field and refusal line.
test("a reviewer result prompt omits refusedModel and keeps its former bytes", () => {
  const result = { role: "reviewer", status: "error", error: "reviewer failed." };
  const plain = resultPrompt({ result, stepsUsed: 1, maxSteps: 3 });
  const withRefusal = resultPrompt({
    result: { ...result, refusedModel: "p/m" },
    stepsUsed: 1,
    maxSteps: 3,
  });
  expect(withRefusal).toBe(plain);
});

// Usefulness: verifies the compare-head prompt states the continuation rule, so the orchestrator
// of a continued run knows the transcript records the flag but a continuation must pass it again
// and that omitting it disables the runtime compare (issue #1104). A run without the flag states none.
describe("compare-head run prompt", () => {
  const base = { task: "t", maxSteps: 3 };

  // Usefulness: verifies the compare-head prompt states the flag, that a continuation does not
  // restore it, and that omitting it runs no runtime compare, for a fresh and a continued run.
  test("states that a continuation selects the flag again", () => {
    for (const continued of [false, true]) {
      const prompt = initialPrompt({ ...base, compareHead: 42, continued });
      expect(prompt).toContain("--compare-head 42");
      expect(prompt).toContain(
        "The transcript records the flag. A continuation does not restore it. Each invocation selects --compare-head again. Omitting it on a continuation runs no runtime compare.",
      );
    }
    expect(initialPrompt(base)).not.toContain("--compare-head");
  });
});

// Usefulness: verifies a compare-head run renders the bounded required and all-checks waits. An
// orchestrator that cannot wait requires a full suite (issue #1391).
test("compare-head prompt renders bounded wait commands or a full-suite requirement", () => {
  const waiting = initialPrompt({
    task: "t",
    maxSteps: 3,
    compareHead: 42,
    orchestratorKind: "claude",
    timeout: 30,
    waitCommand: [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }],
  });
  expect(waiting).toContain(
    "agent-loop role wait-checks --cwd work --pr 42 --head <reviewed.head> --timeout 10",
  );
  expect(waiting).toContain(
    "agent-loop role wait-checks --cwd work --all --pr 42 --head <reviewed.head> --timeout 2",
  );
  expect(waiting).not.toContain("--timeout 300");
  expect(waiting).toContain("run the required wait on the reviewed head first");
  expect(waiting).toContain("A wait result can ask for the --all wait.");
  expect(withOutcome(waiting, "refusal")).toContain("Run the --all command on the same head");
  expect(waiting).toContain("A pending or failing check goes into notDone or blocks the finish.");
  const fallback = initialPrompt({
    task: "t",
    maxSteps: 3,
    compareHead: 42,
    orchestratorKind: "codex",
  });
  expect(fallback).toContain("require a full test suite through the test slot wrapper.");
  expect(fallback).toContain("Require a read of every check on the reviewed head instead.");
  expect(fallback).toContain("A pending or failing check goes into notDone or blocks the finish.");
  expect(initialPrompt({ task: "t", maxSteps: 3 })).not.toContain("all-checks wait");
});

// Usefulness: verifies a result prompt that follows a pr-undeclared event states the same bounded
// wait rule as a compare-head run, and the same fallback when the orchestrator cannot wait, so a
// loop whose worker opens the PR mid-run cannot finish with its checks still running (issue #1987).
test("a pr-undeclared result prompt carries the compare-head wait rule", () => {
  const result = { role: "worker", status: "ok", response: "opened PR #42" };
  const waitCommand = [{ shell: "bash or cmd", command: "agent-loop role wait-checks --cwd work" }];
  const waiting = resultPrompt({
    result,
    stepsUsed: 1,
    maxSteps: 5,
    undeclaredPr: 42,
    orchestratorKind: "claude",
    timeout: 30,
    waitCommand,
  });
  expect(waiting).toContain(
    "agent-loop role wait-checks --cwd work --pr 42 --head <reviewed.head> --timeout 10",
  );
  expect(waiting).toContain(
    "agent-loop role wait-checks --cwd work --all --pr 42 --head <reviewed.head> --timeout 2",
  );
  expect(waiting).toContain("run the required wait on the reviewed head first");
  expect(waiting).toContain("A wait result can ask for the --all wait.");
  expect(withOutcome(waiting, "refusal")).toContain("Run the --all command on the same head");
  expect(waiting).toContain("A pending or failing check goes into notDone or blocks the finish.");

  const fallback = resultPrompt({
    result,
    stepsUsed: 1,
    maxSteps: 5,
    undeclaredPr: 42,
    orchestratorKind: "codex",
  });
  expect(fallback).toContain("require a full test suite through the test slot wrapper.");
  expect(fallback).toContain("Require a read of every check on the reviewed head instead.");
  expect(fallback).toContain("A pending or failing check goes into notDone or blocks the finish.");
});

// Usefulness: verifies requirement "each child prompt rule has one wording" (issue #1185). A rule
// that two prompt surfaces state in two wordings lets a child read them as two rules, and a later
// edit to one copy leaves the other stale. The scan renders every surface that states the rule.
describe("a shared prompt rule keeps one wording on every surface", () => {
  const resultOk = { role: "worker", status: "ok", response: "done" };
  const gated = (orchestratorKind, reviewerKind = "claude", reviewerSandbox = null) =>
    initialPrompt({
      task: "t",
      maxSteps: 5,
      requireCi: 42,
      orchestratorKind,
      reviewerKind,
      reviewerSandbox,
    });
  const matchesIn = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[0]);
  // A surface that drops the rule matches nothing, so each surface must state it at least once.
  const unique = (texts, pattern) => {
    for (const text of texts) {
      expect(matchesIn(text, pattern).length).toBeGreaterThan(0);
    }
    return [...new Set(texts.flatMap((text) => matchesIn(text, pattern)))];
  };

  // Usefulness: verifies the shell-only sandbox limit has one wording across every surface that
  // states it.
  test("the shell-only sandbox limit", () => {
    const surfaces = [
      gated("codex", "codex"),
      gated("copilot", "codex"),
      initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "read-only" }),
      initialPrompt({ task: "t", maxSteps: 5, reviewerSandbox: "workspace-write" }),
      reviewerPrompt({ prompt: "x", sandboxMode: "read-only" }),
      reviewerPrompt({ prompt: "x", sandboxMode: "workspace-write" }),
    ];
    const wordings = unique(surfaces, /That limit covers shell commands only: [^.]*\./g);
    expect(wordings).toHaveLength(1);
    expect(wordings[0]).toMatch(/model-side tools, such as web search,/);
  });

  // Usefulness: verifies the PR head condition of a finish has one wording across every surface
  // that states it.
  test("the PR head condition of a finish", () => {
    const surfaces = [
      initialPrompt({ task: "t", maxSteps: 5, compareHead: 7 }),
      resultPrompt({ result: resultOk, stepsUsed: 1, maxSteps: 5, undeclaredPr: 7 }),
    ];
    const wordings = unique(surfaces, /until the PR is open, its head \w+ the reviewed commit/g);
    expect(wordings).toHaveLength(1);
  });

  // Usefulness: verifies the pending required check rule of the gate has one wording across every
  // surface that states it.
  test("the pending required check rule of the gate", () => {
    const surfaces = [gated("codex", "codex"), gated("copilot", "codex")];
    const wordings = unique(
      surfaces,
      /A required check still pending is not a finish condition\.[\s\S]*?Dispatch the reviewer when the gate refuses, or abort with the pending check named in the reason\./g,
    );
    expect(wordings).toHaveLength(1);
  });
});

// Usefulness: verifies the first prompt delegates the named-refspec push rule to the worker prompt with no command.
test("initialPrompt delegates the named-refspec push rule to the worker prompt", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 }).replace(/\s+/g, " ");
  expect(prompt).toContain(
    "For PR work, name the PR branch in the worker prompt: the worker commits and pushes there, so the PR head equals the reviewed head.",
  );
  expect(prompt).toContain("The worker prompt carries the named-refspec push rule.");
  expect(prompt).not.toContain("matching push-default warning");
  expect(prompt).toContain("Otherwise tell the worker to find it.");
  expect(prompt).toContain("The worker prompt carries the named-refspec push rule.");
  expect(prompt).not.toContain("git push");
  expect(prompt).not.toContain("push.default=matching");
  const worker = workerPrompt("do the task", true).replace(/\s+/g, " ");
  expect(worker).toContain(
    "For PR work, the dispatcher names the PR branch or tells you to find it.",
  );
  expect(worker).toContain(
    "Push only with `git push -u origin <branch>`, which names the refspec, and never with a plain `git push`.",
  );
  expect(worker).not.toContain("push.default=matching");
});

// Usefulness: verifies the headless wait bound follows the turn --timeout the run
// was started with. Thus a wait the orchestrator runs ends before the turn does,
// and the run cannot end on exit 1 with no action (issue #348).
test("the orchestrator prompt states a wait bound below the run's turn timeout", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const orch = scripted([JSON.stringify({ action: "abort", reason: "stop" })]);
    await runLoop({
      task: "PR work: address issue 43 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      timeout: 60,
      requireCi: 42,
      gh: prGateGh("0".repeat(40)),
      roles: {
        orchestrator: { kind: "claude", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { claude: orch, work: scripted([]), rev: scripted([]) },
    });

    const prompt = orch.recorded[0].prompt;
    expect(prompt).toContain(`--cwd "${resolve(repo).replaceAll("\\", "/")}" --pr 42 --timeout 25`);
    expect(prompt).not.toContain("--watch");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a run whose turn --timeout is too short for any bounded
// wait tells the orchestrator not to wait. Such a run gets no wait the turn
// cannot hold (issue #348).
test("the orchestrator prompt names no wait when the turn timeout is too short", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const orch = scripted([JSON.stringify({ action: "abort", reason: "stop" })]);
    await runLoop({
      task: "PR work: address issue 43 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      timeout: 8,
      requireCi: 42,
      gh: prGateGh("0".repeat(40)),
      roles: {
        orchestrator: { kind: "claude", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { claude: orch, work: scripted([]), rev: scripted([]) },
    });

    const prompt = orch.recorded[0].prompt;
    expect(prompt).not.toContain("--pr 42 --timeout");
    expect(prompt).toMatch(/cannot wait for the required checks/i);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const BODY_EDIT_LOCKED_MARKER =
  "A worker that edits a shared issue or pull request body uses body-lock for each read, replace, or append call.";
const PR_BRANCH_PARENT_MARKER = "For PR work, name the PR branch in the worker prompt";
const PUSH_RULE_PARENT_MARKER = "The worker prompt carries the named-refspec push rule.";
const BODY_EDIT_SHORT_MARKER =
  "A worker that edits the body of a shared issue or pull request takes no body lock in this run.";
const NO_SHELL_GENERAL_MARKER = "The worker has no shell, so it runs no command, commit, or push.";

// Usefulness: issue #2721 gives a no-shell worker the short body rule and one general shell rule before the worker rules.
test("initialPrompt gives a no-shell worker the short body rule and the general shell rule", () => {
  for (const mode of ["work-first", "review-first"]) {
    const shell = initialPrompt({ task: "Implement feature X", maxSteps: 10, mode });
    expect(shell).toContain(BODY_EDIT_LOCKED_MARKER);
    expect(shell).toContain(PR_BRANCH_PARENT_MARKER);
    expect(shell).toContain(PUSH_RULE_PARENT_MARKER);
    expect(shell).not.toContain(BODY_EDIT_SHORT_MARKER);
    expect(shell).not.toContain(NO_SHELL_GENERAL_MARKER);
    const noShell = initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      mode,
      workerNoShell: true,
    });
    expect(noShell).toContain(BODY_EDIT_SHORT_MARKER);
    expect(noShell).toContain("It reads the body before the write and again after the write.");
    expect(noShell).toContain("A concurrent writer can still drop a line.");
    expect(noShell).not.toContain(BODY_EDIT_LOCKED_MARKER);
    expect(noShell).not.toContain(PR_BRANCH_PARENT_MARKER);
    expect(noShell).not.toContain(PUSH_RULE_PARENT_MARKER);
    expect(noShell).toContain(NO_SHELL_GENERAL_MARKER);
    expect(noShell).toContain("Do not dispatch a worker for an action that needs a shell.");
    expect(noShell).toContain("Record that action under `notDone` and `open`.");
    expect(noShell).toContain("This rule wins over each worker rule that needs a shell");
    expect(noShell.indexOf(NO_SHELL_GENERAL_MARKER)).toBeLessThan(
      noShell.indexOf("You have a maximum step budget"),
    );
    expect(noShell.indexOf(NO_SHELL_GENERAL_MARKER)).toBeLessThan(
      noShell.indexOf("A worker result carries workTree"),
    );
  }
  const reviewOnly = initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    mode: "review-only",
  });
  expect(reviewOnly).not.toContain(NO_SHELL_GENERAL_MARKER);
  expect(reviewOnly).not.toContain(BODY_EDIT_SHORT_MARKER);
  expect(
    initialPrompt({
      task: "Implement feature X",
      maxSteps: 10,
      mode: "review-only",
      workerNoShell: true,
    }),
  ).toBe(reviewOnly);
  const shellOptions = { task: "Implement feature X", maxSteps: 10, mode: "work-first" };
  expect(initialPrompt({ ...shellOptions, workerNoShell: false })).toBe(
    initialPrompt(shellOptions),
  );
});

// Usefulness: issue #2721 makes runLoop pass workerNoShell to initialPrompt for both states.
test("runLoop passes workerNoShell to initialPrompt", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    for (const workerNoShell of [false, true]) {
      const orch = scripted([JSON.stringify({ action: "abort", reason: "stop" })]);
      await runLoop({
        task: "Implement feature X",
        cwd: repo,
        maxSteps: 5,
        workerNoShell,
        roles: {
          orchestrator: { kind: "claude", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { claude: orch, work: scripted([]), rev: scripted([]) },
      });
      const prompt = orch.recorded[0].prompt;
      if (workerNoShell) {
        expect(prompt).toContain(BODY_EDIT_SHORT_MARKER);
        expect(prompt).toContain(NO_SHELL_GENERAL_MARKER);
        expect(prompt).not.toContain(PR_BRANCH_PARENT_MARKER);
        expect(prompt).not.toContain(PUSH_RULE_PARENT_MARKER);
      } else {
        expect(prompt).toContain(BODY_EDIT_LOCKED_MARKER);
        expect(prompt).toContain(PR_BRANCH_PARENT_MARKER);
        expect(prompt).toContain(PUSH_RULE_PARENT_MARKER);
        expect(prompt).not.toContain(BODY_EDIT_SHORT_MARKER);
        expect(prompt).not.toContain(NO_SHELL_GENERAL_MARKER);
      }
    }
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

// Usefulness: verifies the headless prompt omits the rules for a dispatch envelope
// field and for a refused `--cwd`, which a headless run never receives, while the
// interactive instructions keep both for the parent that does (issue #1938). A
// prompt that states a rule the run cannot act on spends its budget on dead text.
test("the headless prompt omits rules for fields a headless run never receives", async () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  const instructions = await readFile(join(repoRoot, "docs/orchestrator-instructions.md"), "utf8");

  // The `localFilesDiffer` field is added only to a `role dispatch` envelope.
  expect(prompt).not.toContain("localFilesDiffer");
  expect(prompt).not.toContain("A later dispatch envelope");
  expect(prompt).not.toContain("For `source`, the source changed after the copy.");
  expect(instructions).toContain("localFilesDiffer");
  expect(instructions).toContain("For `source`, the source changed after the copy.");

  // A refused `--cwd` ends a headless run before its first orchestrator turn.
  for (const rule of [
    "A refused `--cwd` is not the parent's to repair",
    "Abort only when a non-terminal run exists at the refused `--cwd`",
    "One rule covers every refused `--cwd`",
  ]) {
    expect(prompt, rule).not.toContain(rule);
    expect(instructions, rule).toContain(rule);
  }
});

// Usefulness: verifies issue #2259: the headless prompt states that a failed worker turn carries
// workTree, because the headless parent reads the result prompt of a failed turn and routes the
// next turn from that field.
test("initialPrompt states that a failed worker turn carries workTree", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expectRule(prompt, /workTree/, /failed worker turn/i);
  // The headless runtime reads no PR for the envelope, so its copy names no PR field.
  expect(prompt).not.toContain("A failed worker turn carries pr");
});

// Usefulness: verifies the first prompt omits rules for conditional fields and each result prompt adds one.
test("conditional field rules render only in a result prompt that carries the field", () => {
  const cases = [
    [
      "localSourceChangedInTurn",
      ["src/local.txt"],
      /Report it under open, and ask the user before refreshing the copy/,
    ],
    [
      "sharedGitChanged",
      ["core.hooksPath"],
      /A worker envelope carries sharedGitChanged for shared Git state changed outside the work tree/,
    ],
    [
      "mainWorkTreeChanged",
      ["file.txt"],
      /For mainWorkTreeChanged, leave the main work tree change to the user/,
    ],
    [
      "mainWorkTreeFastForward",
      { before: "aaa", after: "bbb" },
      /report mainWorkTreeFastForward under open in the finish summary with no stop/,
    ],
    [
      "mainWorkTreeChangedInTurn",
      ["file.txt"],
      /An edit that the turn restores before it ends appears as mainWorkTreeChangedInTurn/,
    ],
    [
      "lockfileChanged",
      ["pnpm-lock.yaml"],
      /A worker envelope carries lockfileChanged when the turn changed a lockfile/,
    ],
    [
      "inheritedTmpdirEntries",
      ["m54-3db54ca8"],
      /A reviewer or worker envelope carries inheritedTmpdirEntries for new names/,
    ],
    [
      "packageStoreEntries",
      ["v11/projects/hash1"],
      /A reviewer envelope carries packageStoreEntries only when/,
    ],
    [
      "hookOutsideSlot",
      ["pre-push"],
      /A worker envelope carries `hookOutsideSlot` for a hooked commit or push outside any slot interval/,
    ],
    [
      "reportOutsideBlockLabels",
      ["Why"],
      /points outside the report record adds `reportOutsideBlockLabels`/,
    ],
    [
      "reportCopiedTaskLabels",
      ["Conclusion"],
      /value equals an init task value adds `reportCopiedTaskLabels`/,
    ],
    ["refusal", "provider-safety", /do not resend the same prompt/],
    [
      "testRun",
      { status: "pass", exitCode: 0, advisory: true },
      /This run has a test command \(--test-cmd\)/,
    ],
  ];
  const initial = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  const plain = resultPrompt({
    result: { role: "worker", status: "ok", response: "done" },
    stepsUsed: 1,
    maxSteps: 5,
  });
  for (const [field, value, rule] of cases) {
    expect(initial, field).not.toMatch(rule);
    if (field !== "refusal") expect(initial, field).not.toMatch(new RegExp(`\\b${field}\\b`));
    expect(plain, field).not.toMatch(rule);
    const prompt = resultPrompt({
      result: { role: "worker", status: "ok", response: "done", [field]: value },
      stepsUsed: 1,
      maxSteps: 5,
    });
    expect(prompt, field).toMatch(rule);
  }
  expect(initial).not.toMatch(/\bundeclaredPr\b/);
  const undeclared = resultPrompt({
    result: { role: "worker", status: "ok", response: "done" },
    stepsUsed: 1,
    maxSteps: 5,
    undeclaredPr: 42,
  });
  expect(undeclared).toMatch(/"undeclaredPr":\s*42/);
  expect(undeclared).toMatch(/A finish with "unresolvedCompare": true is refused/);
});
// Usefulness: verifies review-only result rules name a reviewer only and drop the worker tmpdir sentences, while the other modes keep the original wording, so reverting any one rule gate fails.
test("review-only result rules drop worker wording and keep the reviewer sentences", () => {
  const render = (mode, field, value) =>
    resultPrompt({
      result: { role: "reviewer", status: "ok", response: "done", [field]: value },
      stepsUsed: 1,
      maxSteps: 5,
      mode,
    });
  const ruleBlock = (text, needle) => {
    const at = text.indexOf(needle);
    expect(at, needle).toBeGreaterThanOrEqual(0);
    const start = text.lastIndexOf("\n- ", at);
    const end = text.indexOf("\nYou must NOT write to GitHub", at);
    return text.slice(start === -1 ? at : start, end === -1 ? undefined : end);
  };
  const others = ["work-first", "review-first", null];
  {
    const needle = "carries localSourceChangedInTurn when";
    const ro = ruleBlock(
      render("review-only", "localSourceChangedInTurn", ["src/local.txt"]),
      needle,
    );
    expect(ro).toContain(
      "A reviewer envelope carries localSourceChangedInTurn when a copied source changed inside that turn window.",
    );
    expect(ro).not.toContain("A worker or reviewer envelope");
    expect(ro).toContain("Report it under open, and ask the user before refreshing the copy.");
    for (const mode of others) {
      const other = ruleBlock(render(mode, "localSourceChangedInTurn", ["src/local.txt"]), needle);
      expect(other).toContain(
        "A worker or reviewer envelope carries localSourceChangedInTurn when",
      );
    }
  }
  {
    const needle = "points outside the report record adds";
    const ro = ruleBlock(render("review-only", "reportOutsideBlockLabels", ["Why"]), needle);
    expect(ro).toContain("A reviewer report whose value points outside the report record adds");
    expect(ro).not.toContain("A worker or reviewer report");
    expect(ro).toContain(
      "Dispatch one turn of the same role that asks for the named result inside the report record.",
    );
    for (const mode of others) {
      const other = ruleBlock(render(mode, "reportOutsideBlockLabels", ["Why"]), needle);
      expect(other).toContain(
        "A worker or reviewer report whose value points outside the report record adds",
      );
    }
  }
  {
    const needle = "value equals an init task value adds";
    const ro = ruleBlock(render("review-only", "reportCopiedTaskLabels", ["Conclusion"]), needle);
    expect(ro).toContain("A reviewer report whose value equals an init task value adds");
    expect(ro).not.toContain("A worker or reviewer report");
    expect(ro).toContain(
      "Dispatch one turn of the same role that asks for the copied result, restated inside the report record.",
    );
    for (const mode of others) {
      const other = ruleBlock(render(mode, "reportCopiedTaskLabels", ["Conclusion"]), needle);
      expect(other).toContain(
        "A worker or reviewer report whose value equals an init task value adds",
      );
    }
  }
  {
    const needle = "carries inheritedTmpdirEntries for new names";
    const ro = ruleBlock(render("review-only", "inheritedTmpdirEntries", ["x"]), needle);
    expect(ro).toContain(
      "A reviewer envelope carries inheritedTmpdirEntries for new names in the inherited temporary directory, reported too.",
    );
    expect(ro).toContain(
      "A literal-tmp/ name is an entry of a literal system temporary directory.",
    );
    expect(ro).not.toContain("A reviewer or worker envelope carries");
    expect(ro.toLowerCase()).not.toContain("worker");
    expect(ro).toContain(
      "An unattributed name with the literal-tmp/ prefix goes under `notes` in the finish summary, by name, and never under `open`.",
    );
    expect(ro).toContain(
      "literal-tmp/opencode-pty-<uid> name with a numeric user id is an expected tool entry",
    );
    expect(ro).toContain(
      "An entry that a turn explicitly reports as its own leftover stays actionable: report it under `open` and name the turn report.",
    );
    expect(ro).toContain("The parent never deletes an entry that inheritedTmpdirEntries names");
    expect(ro).toContain("A reviewer Notes line never makes an entry safe to delete.");
    for (const mode of others) {
      const other = ruleBlock(render(mode, "inheritedTmpdirEntries", ["x"]), needle);
      expect(other).toContain("A reviewer or worker envelope carries inheritedTmpdirEntries");
    }
  }
});

// Usefulness: verifies the headless prompt renders only the json report follow-up rules.
test("initialPrompt renders only the json report follow-up rules", () => {
  const prompt = `${initialPrompt({ task: "Implement feature X", maxSteps: 10 })}\n${nullReportPrompt("worker")}`;
  expect(prompt).toContain(
    "That turn asks only for the previous turn's report record, with keys in order and no new work",
  );
  expect(prompt).not.toContain("previous closing block");
  expect(prompt).not.toContain("closing block labels");
});

// Usefulness: verifies the first prompt holds no worker shell command, git push included.
test("initialPrompt holds no worker shell command", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  for (const command of [
    "gh issue edit",
    "gh pr edit",
    "wc -c",
    "node -e",
    "gh pr view",
    "gh issue view",
    "--body-file",
    "--append",
    "body-lock --repo",
    "git push",
    "git push -u",
    "git commit",
    "git status",
    "git add",
    "git diff",
    "git worktree",
    "agent-loop role wait-checks --pr",
  ]) {
    expect(prompt, command).not.toContain(command);
  }
  const startMarker = "\n- A worker that edits ";
  const start = prompt.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const rule = prompt.slice(start).split("\n- ")[1];
  expectRule(rule, /worker prompt/i, /body-lock read, replace, and append forms/i);
});

// Usefulness: a timeout result keeps the result payload bytes and adds no line without a switch,
// so the on-demand rule appears only on the result that changed the worker session.
test("resultPrompt keeps the bytes of a timeout result without a switch", () => {
  const result = {
    role: "worker",
    status: "error",
    error: "worker timed out after 10 seconds",
  };
  const plain = resultPrompt({ result, stepsUsed: 1, maxSteps: 5 });
  const marked = resultPrompt({
    result: { ...result, timedOut: true },
    stepsUsed: 1,
    maxSteps: 5,
  });
  const repeated = resultPrompt({
    result: { ...result, timedOut: true },
    stepsUsed: 2,
    maxSteps: 5,
  });
  expect(marked).toBe(plain);
  expect(repeated).not.toContain("next worker turn is a new session on another model");
  const payloadLine = (prompt) => prompt.split("\n").find((line) => line.startsWith('{"role":'));
  expect(payloadLine(marked)).toBe(payloadLine(plain));
  expect(payloadLine(marked)).not.toContain("timedOut");

  const switched = resultPrompt({
    result: { ...result, timedOut: true },
    stepsUsed: 1,
    maxSteps: 5,
    workerModelSwitched: true,
  });
  expect(switched).toContain(
    "The next worker turn is a new session on another model, so its prompt must be self-contained.",
  );
  expect(payloadLine(switched)).toBe(payloadLine(plain));
});

// Usefulness: acceptance of #2754: the headless orchestrator writes the child prompts, so its full turn carries the rule in each mode.
test("the first orchestrator turn carries the GitHub credential rule in each mode", () => {
  for (const mode of [null, "work-first", "review-first", "review-only"]) {
    const prompt = initialPrompt({ task: "Fix the bug", maxSteps: 4, mode });
    expect(prompt, String(mode)).toContain(PARENT_CREDENTIAL_RULE);
  }
});

// Usefulness: verifies #2720: the report follow-up rule of a reviewer arrives with the null report
// and states the exact-snapshot conditions. The first prompt holds neither.
test("a null reviewer report brings the follow-up rule and its exact-snapshot conditions", () => {
  const result = { role: "reviewer", status: "ok", report: null, response: "no record" };
  const next = resultPrompt({ result, stepsUsed: 1, maxSteps: 5 });
  const first = initialPrompt({ task: "T", maxSteps: 5 });

  expect(next).toContain("gets one run_reviewer turn of the same role");
  expect(next).toContain("`reviewed.exact: true`");
  expect(first).not.toContain("turn of the same role");
  expect(first).not.toContain("reviewed.exact");
});
