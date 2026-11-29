import { expect, test } from "vite-plus/test";
import {
  copiedTaskReportLabels,
  hasClosingBlockAttempt,
  acceptanceFailure,
  missingRequiredReportLabels,
  outsideBlockReportLabels,
  parseReportBlock,
  parseVerdict,
  parsesOnlyWithBoldLabels,
  repairedReportMatches,
  reportForResult,
} from "../../src/lib/report.mjs";

const REPORT = "Conclusion: done\nWhy: tests pass\nBlockers: none";

// Usefulness: verifies parseReportBlock extracts the required labels and
// defaults the optional notes and deferred labels to null when absent, so a
// response in the pre-#214 format stays parseable (issue #214).
test("parseReportBlock extracts the closing block and defaults optional labels", () => {
  expect(parseReportBlock(REPORT)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies the optional Notes and Deferred labels reach the parsed
// report, so non-blocking findings and out-of-scope items survive into the
// envelope instead of being dropped (issue #214).
test("parseReportBlock extracts the optional Notes and Deferred labels", () => {
  const response = `${REPORT}\nNotes: tidy the helper later\nDeferred: migrate the legacy path`;
  expect(parseReportBlock(response)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: "tidy the helper later",
    deferred: "migrate the legacy path",
  });
});

// Usefulness: verifies a present-but-empty optional label maps to null rather
// than a misleading empty string.
test("parseReportBlock maps an empty optional label to null", () => {
  expect(parseReportBlock(`${REPORT}\nChecks:\nNotes:\nDeferred:`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies the parser names Conclusion for the reviewer case, a block that starts at
// Why (issue #1520). That response has no Conclusion line and no prose line before the first label.
// No other test covers a missing leading label.
test("missingRequiredReportLabels names Conclusion when the block starts at Why", () => {
  const response = "Why: tests pass\nBlockers: none\nChecks: npm test";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Conclusion"]);
});

// Usefulness: verifies a folded list under a required label counts as present, so the reviewer
// case names only Blockers (issue #1520). A raw label scan reports Why as missing and fails.
test("missingRequiredReportLabels reads a folded list under a required label", () => {
  const response = "Conclusion: done\nWhy:\n- tests pass\nChecks: npm test";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Blockers"]);
});

// Usefulness: verifies a table under one label does not discard the folded value of another, so a
// block that holds a table still names only the labels that are absent (issue #2014 review). The
// table refusal stays in the report itself.
test("missingRequiredReportLabels keeps a folded label when another label holds a table", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- 12 passed",
    "Blockers: none",
    "Notes:",
    "| a | b |",
    "| --- | --- |",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual([]);
});

// Usefulness: verifies a folded list under each required label counts as present and the block
// parses (issue #1520). A label is present exactly when the parser reads a value for it.
test.each([
  ["Conclusion", "Conclusion:\n- done\nWhy: ok\nBlockers: none"],
  ["Why", "Conclusion: done\nWhy:\n- ok\nBlockers: none"],
  ["Blockers", "Conclusion: done\nWhy: ok\nBlockers:\n- none"],
])("missingRequiredReportLabels reads a folded list under %s", (_label, response) => {
  expect(parseReportBlock(response)).not.toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual([]);
});

// Usefulness: verifies the parser names Why when a block has every other required label
// (issue #1520).
test("missingRequiredReportLabels names Why", () => {
  const response = "Conclusion: done\nBlockers: none\nChecks: npm test";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Why"]);
  expect(missingRequiredReportLabels("Conclusion: done\nWhy:\nBlockers: none")).toEqual(["Why"]);
});

// The issue #1601 first-turn shape: prose, an unlabeled `Verification:` list, then the labels
// with no `Why:`, and a trailing bold line.
const ISSUE_1601_SHAPE = [
  "The worker changed the parser and the preamble.",
  "",
  "The new test covers the observed shape.",
  "",
  "The change lands on the named branch.",
  "",
  "Verification:",
  "- **Local checks:** the targeted tests passed",
  "- **#1601 edit:** the prompt and the parser test changed",
  "",
  "Conclusion: the parser names the missing label.",
  "",
  "Blockers: none.",
  "",
  "Checks: the targeted tests passed",
  "Notes: none",
  "Deferred: none",
  "",
  "**PR:** #1602 (https://example.test/pull/1602)",
].join("\n");

// Usefulness: acceptance #1601: the observed first-turn shape without `Why:` stays null and names `Why`.
test("missingRequiredReportLabels names Why for the issue #1601 first-turn shape", () => {
  expect(parseReportBlock(ISSUE_1601_SHAPE)).toBeNull();
  expect(missingRequiredReportLabels(ISSUE_1601_SHAPE)).toEqual(["Why"]);
});

// Usefulness: acceptance #1601: the same first-turn shape parses once a `Why:` line supplies the reasons.
test("the issue #1601 first-turn shape parses with a Why line", () => {
  const response = ISSUE_1601_SHAPE.replace(
    "Conclusion: the parser names the missing label.",
    "Conclusion: the parser names the missing label.\nWhy: the reasons belong under the Why label.",
  );
  expect(parseReportBlock(response)).toEqual({
    conclusion: "the parser names the missing label.",
    why: "the reasons belong under the Why label.",
    blockers: "none.",
    checks: "the targeted tests passed",
    notes: "none",
    deferred: "none",
  });
});

// Usefulness: verifies the parser names Blockers when a block has Conclusion and Why
// (issue #1520).
test("missingRequiredReportLabels names Blockers", () => {
  const response = "Conclusion: done\nWhy: tests pass\nChecks: npm test";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Blockers"]);
});

// Usefulness: verifies every missing required label is named, in report order, when two are absent
// (issue #1520). A first-missing-only rule fails this test.
test("missingRequiredReportLabels names both missing labels in report order", () => {
  const response = "Why: tests pass\nChecks: npm test";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Conclusion", "Blockers"]);
});

// Usefulness: verifies a missing label is still named when another rule also makes the block
// unparseable, so the structural failure never hides the cause (issue #1520).
test("missingRequiredReportLabels names a missing label beside a structural failure", () => {
  const response = "Why: tests pass\nBlockers: none\n* dropped item";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Conclusion"]);
});

// Usefulness: verifies a parsed report, a structural failure, and a response with no closing block
// carry no missing label (issue #1520).
test("missingRequiredReportLabels returns an empty list without a missing required label", () => {
  expect(missingRequiredReportLabels(REPORT)).toEqual([]);
  expect(missingRequiredReportLabels(`${REPORT}\nNotes: tidy\n**Deferred**: later`)).toEqual([]);
  expect(missingRequiredReportLabels("looks fine, with no closing block here")).toEqual([]);
});

// Usefulness: verifies the optional Checks label reaches the parsed report,
// while an absent label stays null and never makes the block unparseable
// (issue #217).
test("parseReportBlock extracts the optional Checks label", () => {
  expect(parseReportBlock(`${REPORT}\nChecks: npm test, npm run lint`)).toMatchObject({
    checks: "npm test, npm run lint",
  });
  expect(parseReportBlock(REPORT)).toMatchObject({ checks: null });
});

// Usefulness: verifies a list that directly follows a label with an empty value line is
// that label's value, joined into one line with "; " and the markers stripped, so a worker
// that writes bullets under `Notes:` or `Why:` still yields a report (issue #846).
test("parseReportBlock joins a list under an empty label into that label's value", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\n- item one\n- item two`)).toMatchObject({
    notes: "item one; item two",
  });
  expect(parseReportBlock(`${REPORT}\nNotes: none\nDeferred:\n- item one`)).toMatchObject({
    notes: "none",
    deferred: "item one",
  });
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy:\n- **Tests:** pass\n- **Lint:** clean\nBlockers: none",
    ),
  ).toMatchObject({ why: "**Tests:** pass; **Lint:** clean", blockers: "none" });
});

// Usefulness: verifies the list shapes outside the #846 rule still fail closed.
// The test covers a list under a non-list line, after a repeat label, after an empty
// Verdict line, and after prose.
test("parseReportBlock returns null for a list that no fold shape owns", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\nsome prose\n- item one`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes:\n- item one\nNotes: later`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nVerdict:\n- accept`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes:\n- item one\nprose\n- item two`)).toBeNull();
});

// Usefulness: verifies one level of two-space indented `- ` sub-items under a folded item joins
// into that item with ", ", so a worker that nests a sub-list under a report list still yields a
// report instead of null (issue #870).
test("parseReportBlock joins one level of indented sub-items into their parent item", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy:\n- **Config.** a\n- **Unverified.**\n  - **Overrides:** b\n  - **Version:** c\nBlockers: none",
    ),
  ).toMatchObject({
    why: "**Config.** a; **Unverified.**, **Overrides:** b, **Version:** c",
    blockers: "none",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n  - b`)).toMatchObject({ notes: "a, b" });
});

// Usefulness: verifies sub-list shapes outside #870 fail: no parent, a wrong indent, a blank line, or a filled label.
test("parseReportBlock returns null for a sub-list shape outside the fold", () => {
  for (const list of [
    "  - a",
    "- a\n    - b",
    "- a\n   - b",
    "- a\n\t- b",
    "- a\n  * b",
    "- a\n  -b",
    "- a\n\n  - b",
  ]) {
    expect(parseReportBlock(`${REPORT}\nNotes:\n${list}`)).toBeNull();
  }
  expect(parseReportBlock(`${REPORT}\nNotes: none\n  - a`)).toBeNull();
});

// Usefulness: verifies shape 1 folds a deeper level into its parent item, so the report parses
// instead of returning null (issue #1917).
test("parseReportBlock folds a deeper list level under a label", () => {
  const response = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- Step one:",
    "  - Decision one:",
    "    - Accept the helper.",
    "    - Add the test.",
    "  - Decision two:",
    "    - Keep the name.",
    "- Step two",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    notes:
      "Step one:, Decision one:, Accept the helper., Add the test., Decision two:, Keep the name.; Step two",
  });
});

// Usefulness: verifies shape 3 folds a deeper level under a bold item, so a report with two
// numbered blockers parses instead of returning null (issue #1917).
test("parseReportBlock folds shape 3 with a deeper level under a bold item", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- **Blocker one:**",
    "  - It fails.",
    "  - It waits.",
    "- **Blocker two:**",
    "  - It passes.",
    "  - It resumes.",
    "    - Again one.",
    "    - Again two.",
    "Blockers: none",
    "Checks: npm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "**Blocker one:**, It fails., It waits.; **Blocker two:**, It passes., It resumes., Again one., Again two.",
  });
});

// Usefulness: verifies a faithful repair of a shape 1 report matches the original, so the repair
// turn can accept the restated block (issue #1917).
test("a faithful repair of a shape 1 report matches the original response", () => {
  const original = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- Step one:",
    "  - Decision one:",
    "    - Accept the helper.",
    "    - Add the test.",
    "- Step two",
    "Deferred: none",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- Step one:",
    "  - Decision one:",
    "    - Accept the helper.",
    "    - Add the test.",
    "- Step two",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(true);
});

// Usefulness: verifies a repair that adds a word to a shape 1 finding is refused, so a repair
// cannot change the original content (issue #1917).
test("a repair that changes a shape 1 finding does not match", () => {
  const original = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- Step one:",
    "  - Decision one:",
    "    - Accept the helper.",
    "- Step two",
    "Deferred: none",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- Step one:",
    "  - Decision one:",
    "    - Accept the helper now.",
    "- Step two",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(false);
});

// Usefulness: verifies a repair cannot move a Blockers value to another label, so a restatement
// that moves content never hides a blocker (issue #2015).
test("a repair that moves a blocker to another label does not match", () => {
  const original = [
    "Conclusion: done",
    "Blockers: tests fail",
    "Checks: npm test",
    "Notes: flaky",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: none",
    "Blockers: none",
    "Checks: npm test; tests fail",
    "Notes: flaky",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(false);
});

// Usefulness: verifies a faithful repair keeps every label shape the parser folds, so a label that
// the parser reads as non-empty is never treated as empty (issue #2015 review). The star list under
// Checks makes each original block null.
test("a faithful repair keeps each folded label shape", () => {
  const shapes = {
    inline: { lines: ["Notes: keep"], repaired: ["Notes: keep"] },
    dashList: { lines: ["Notes:", "- -"], repaired: ["Notes:", "- -"] },
    nestedList: {
      lines: ["Notes:", "- keep", "  - deep"],
      repaired: ["Notes:", "- keep", "  - deep"],
    },
    proseContinuation: {
      lines: ["Notes: first line", "  second line"],
      repaired: ["Notes: first line second line"],
    },
    boldLead: {
      lines: ["Notes: keep", "", "**Detail.**", "- one"],
      repaired: ["Notes: keep", "", "**Detail.**", "- one"],
    },
  };
  for (const [name, { lines, repaired }] of Object.entries(shapes)) {
    const original = [
      "Conclusion: done",
      "Why: tests pass",
      "Blockers: none",
      "Checks: npm test failed",
      "* npm run lint",
      ...lines,
    ].join("\n");
    const repairedResponse = [
      "Conclusion: done",
      "Why: tests pass",
      "Blockers: none",
      "Checks: npm test failed; npm run lint",
      ...repaired,
    ].join("\n");
    const report = parseReportBlock(repairedResponse);
    expect(report, name).not.toBeNull();
    expect(report.notes, name).toBeTruthy();
    expect(repairedReportMatches(original, repairedResponse, report), name).toBe(true);
  }
});

// Usefulness: verifies a fallback original keeps the inherited match for a faithful repair, so the
// added-value check never applies when the parser returns no per-label values (issue #2015 review).
test("a fallback original keeps the inherited match for a faithful repair", () => {
  const original = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks:",
    "- npm test passed",
    "Checks: npm test passed",
    "Notes:",
    "- -",
    "Verdict: accept",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test passed",
    "Notes:",
    "- -",
    "Verdict: accept",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report, { reviewer: true })).toBe(true);
});

// Usefulness: verifies an ordered list (`N. ` at column 0) directly under a label folds like a
// dash list, and that its sub-items fold at the column where the item text starts, so a worker that
// mirrors an ordered list from its parent prompt still yields a report (issue #915).
test("parseReportBlock folds an ordered list and its aligned sub-items under a label", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy:\n1. **No lint config.** a\n2. **Stale config.** b\nBlockers: none",
    ),
  ).toMatchObject({ why: "**No lint config.** a; **Stale config.** b", blockers: "none" });
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy:\n1. **Config-only push:** a\n2. **Ambient config:** b\n   - c\n   - d\nBlockers: none",
    ),
  ).toMatchObject({ why: "**Config-only push:** a; **Ambient config:** b, c, d" });
  expect(parseReportBlock(`${REPORT}\nNotes:\n10. a\n    - b`)).toMatchObject({ notes: "a, b" });
  expect(parseReportBlock(`${REPORT}\nNotes: a\n1. b`)).toMatchObject({ notes: "a; b" });
});

// Usefulness: verifies ordered shapes outside #915 fail: wrong indent, `)`, double space, and two blank lines, so raw keeps the text.
test("parseReportBlock returns null for an ordered-list shape outside the fold", () => {
  for (const list of ["\n1. a\n  - b", "\n1) a", "\n1.  a", "\n\n\n1. a"]) {
    expect(parseReportBlock(`${REPORT}\nNotes:${list}`)).toBeNull();
  }
});

// Usefulness: verifies the issue #1603 ordered sub-list under a dash item folds into its parent with `, `, not null.
test("parseReportBlock folds an ordered sub-list under a dash item", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- **Review findings:** a",
    "  1. first finding",
    "  2. second finding",
    "- **Next:** b",
    "Blockers: none",
    "Checks: none",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "**Review findings:** a, first finding, second finding; **Next:** b",
  });
});

// Usefulness: verifies the issue #1603 blank-line ordered list joins the label value with `; ` and keeps its dash sub-items.
test("parseReportBlock folds an ordered list after one blank line under a label value", () => {
  const response = [
    "Conclusion: done",
    "Why: Three findings.",
    "",
    "1. **First:** a",
    "   - sub one",
    "   - sub two",
    "2. **Second:** b",
    "3. **Third:** c",
    "Blockers: none",
    "Checks: none",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "Three findings.; **First:** a, sub one, sub two; **Second:** b; **Third:** c",
  });
});

// Usefulness: verifies the issue #1603 edge shapes: a wrong indent and a Verdict item refuse, while a mixed marker folds.
test("parseReportBlock folds or refuses the ordered sub-list edge shapes", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n   1. b`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nVerdict: accept\n  1. b`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes: value\n\n1. Verdict: reject`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes: value\n\n1. **Verdict:** reject`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n  - b\n  1. c`)).toMatchObject({
    notes: "a, b, c",
  });
});

// Usefulness: verifies an ordered item that opens with a bold report label stays unparseable, as origin/main did.
test("parseReportBlock refuses an ordered item that opens with a bold report label", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\n1. **Notes:** x`)).toBeNull();
});

// Usefulness: verifies a dash sub-item that holds Verdict folds as origin/main did, so no report is lost.
test("parseReportBlock folds a dash sub-item that holds Verdict", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n  - **Verdict:** reject`)).toMatchObject({
    notes: "a, **Verdict:** reject",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n  - Verdict: reject`)).toMatchObject({
    notes: "a, Verdict: reject",
  });
});

// Usefulness: verifies a non-list line after an empty optional label, for
// example a closing sentence or a lone code fence, does not make the block
// unparseable; only a list that would be dropped is flagged (issue #229).
test("parseReportBlock keeps a block whose empty optional label only a non-list line follows", () => {
  expect(parseReportBlock(`${REPORT}\nDeferred:\nLet me know if the fix looks right.`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(parseReportBlock(`${REPORT}\nDeferred:\n\`\`\``)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies an empty optional label directly followed by the next
// label is not mistaken for dropped text, so the block still parses and the
// other labels survive (issue #229). The reviewer's Verdict line is a label
// boundary too.
test("parseReportBlock keeps an empty optional label that a label follows", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\nDeferred: migrate the legacy path`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: "migrate the legacy path",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\nDeferred:\nVerdict: accept`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a label wrapped in markdown emphasis is not silently
// dropped; the whole block is unparseable, so `raw` carries its value (issue
// #243). The `**Deferred:**` form is now a label and has its own test (issue
// #1483).
test("parseReportBlock returns null when a label is decorated with emphasis", () => {
  expect(
    parseReportBlock(
      `${REPORT}\nNotes: tidy the helper later\n*Deferred:* migrate the legacy path`,
    ),
  ).toBeNull();
});

// Usefulness: verifies the common markdown label decorations — emphasis closed
// before or after the colon, a heading, a blockquote, a code span, an ordered
// list marker, and a space before the colon — all make the block unparseable,
// so no decorated label value is dropped silently (issue #243).
test("parseReportBlock returns null for common decorated label forms", () => {
  const forms = [
    "**Deferred**: migrate the legacy path",
    "*Deferred:* migrate the legacy path",
    "_Deferred:_ migrate the legacy path",
    "### Deferred: migrate the legacy path",
    "> Deferred: migrate the legacy path",
    "`Deferred:` migrate the legacy path",
    "1. Deferred: migrate the legacy path",
    "Deferred : migrate the legacy path",
  ];
  for (const line of forms) {
    expect(parseReportBlock(`${REPORT}\n${line}`), line).toBeNull();
  }
});

// Usefulness: verifies an indented label does not have its value dropped
// silently; the whole block is unparseable, so `raw` carries the text (issue
// #243).
test("parseReportBlock returns null when a label is indented", () => {
  expect(
    parseReportBlock(`${REPORT}\nNotes: tidy\n  Deferred: migrate the legacy path`),
  ).toBeNull();
});

// Usefulness: verifies a bold duplicate keeps last-occurrence-wins, so the bold value is read
// instead of dropped behind the plain one (issue #1483).
test("parseReportBlock reads a bold label that shadows a plain one", () => {
  expect(parseReportBlock(`${REPORT}\n**Blockers:** the real blocker`)).toMatchObject({
    blockers: "the real blocker",
  });
});

// Usefulness: verifies every list shape other than a column-0 `- ` list under an empty label
// stays unparseable, so a spaceless bullet, a `*` or `+` bullet, an ordered item, and an
// indented bullet never fold into a label value (issues #243 and #846).
test("parseReportBlock returns null for a non-`- ` list under an empty label", () => {
  for (const list of [
    "-a\n-b",
    "- a\n-b",
    "*item",
    "* item",
    "+item",
    "+ item",
    "1.item",
    "1.  item",
    "2) item",
    "  - item",
    "*file*.mjs",
    "-\titem",
    "- item",
    "- item",
    "-  item",
    "- a\n-\titem",
  ]) {
    expect(parseReportBlock(`${REPORT}\nDeferred:\n${list}`)).toBeNull();
    expect(parseReportBlock(`${REPORT}\nChecks:\n${list}`)).toBeNull();
  }
});

// Usefulness: verifies a dash list under an indented label stays unparseable. It also verifies a
// bold label takes its list (issues #846 and #1483). The blank-line shape has its own test.
test("parseReportBlock returns null for a list under a hidden label", () => {
  expect(parseReportBlock("Conclusion: done\nWhy: ok\nBlockers:\n- item")).toMatchObject({
    blockers: "item",
  });
  expect(parseReportBlock(`${REPORT}\n  Notes:\n- item`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\n**Notes:**\n- item`)).toMatchObject({ notes: "item" });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- item\nNotes:\n- other`)).toBeNull();
});

// Usefulness: verifies a `- ` list that directly follows a label that already holds a value folds
// into that value, joined to it and between items with "; ", so the worker shape of issue #879
// (`Why:` text then bold-label bullets) keeps its parsed fields instead of blanking the report.
test("parseReportBlock folds a list that directly follows a label value into that value", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: I found three stale claims and updated each one.\n- **Prompt:** a\n- **Reference doc:** b\nBlockers: none",
    ),
  ).toMatchObject({
    why: "I found three stale claims and updated each one.; **Prompt:** a; **Reference doc:** b",
    blockers: "none",
  });
  expect(parseReportBlock(`${REPORT}\nNotes: two items\n- a\n  - b\n- c`)).toMatchObject({
    notes: "two items; a, b; c",
  });
});

// Usefulness: verifies a label value that itself ends with a colon still counts as a value, so the
// list joins it with "; " instead of being read as an empty label's list (issue #879).
test("parseReportBlock keeps a label value that ends with a colon when a list follows", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy: Details:\n- first\n- second\nBlockers: none"),
  ).toMatchObject({ why: "Details:; first; second" });
  expect(parseReportBlock(`${REPORT}\nNotes: a: b:\n- c`)).toMatchObject({ notes: "a: b:; c" });
});

// Usefulness: verifies a folded list under the required Blockers label never reads as `none`, so a
// worker that lists a blocker under `Blockers: none` is not reported clear (issue #879).
test("parseReportBlock keeps a list under Blockers visible in the blockers value", () => {
  const report = parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\n- real blocker");
  expect(report.blockers).toBe("none; real blocker");
});

// Usefulness: verifies the fold under a label value stays inside the delimiter rule: a list that
// prose or a blank line separates, a non-`- ` list, a sub-item with no parent item, a list that a
// later repeat of the label shadows, and a list after the reviewer Verdict line still fail closed.
test("parseReportBlock returns null for a list after a label value outside the fold rule", () => {
  for (const tail of [
    "Notes: a\nprose\n- b",
    "Notes: a\n-b",
    "Notes: a\n* b",
    "Notes: a\n1) b",
    "Notes: a\n  - b",
    "Notes: a\n- b\nNotes: later",
    "Verdict: accept\n- b",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`), tail).toBeNull();
  }
});

// Usefulness: verifies a non-label line that begins with a word and a colon is
// not mistaken for a decorated label, so the wider #243 rule does not reject
// ordinary prose below an empty optional label.
test("parseReportBlock keeps a non-label line that begins with a word and a colon", () => {
  expect(parseReportBlock(`${REPORT}\nDeferred:\nNote: this is not a report label`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a decorated Verdict line leaves the report parseable; a
// malformed verdict already maps to `unknown`, so it never carries report text
// and must not make the report unparseable (issue #243).
test("parseReportBlock keeps the report when only the Verdict label is decorated", () => {
  expect(parseReportBlock(`${REPORT}\n**Verdict:** accept`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a non-`- ` list under a label that already holds a value is not
// dropped silently; the whole block is unparseable, so `raw` carries the list.
// This covers the required `Blockers` label, which the next turn needs, and the
// optional `Notes` and `Deferred` labels (issue #240).
test("parseReportBlock returns null when a value-bearing label has a following list", () => {
  expect(parseReportBlock(`${REPORT}\nBlockers: see below\n-real blocker`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes: two items\n* a\n* b`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nDeferred: two items\n1) a`)).toBeNull();
});

// Usefulness: verifies the list is flagged even when the next label follows it,
// so a dropped list cannot hide behind an unrelated label (issue #240).
test("parseReportBlock returns null when a list sits between two labels", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: two items\n* a\nDeferred: later`)).toBeNull();
});

// Usefulness: verifies a non-list line after a value-bearing label, for example
// a closing sentence, still parses, so the wider #240 rule does not reject every
// block with trailing prose.
test("parseReportBlock keeps a block whose value-bearing label only a non-list line follows", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: tidy later\nLet me know if that helps.`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: "tidy later",
    deferred: null,
  });
});

// Usefulness: verifies the rule applies to every label, not only the optional
// ones: a `- ` list under `Conclusion` or `Why` folds into the value, and any other list
// shape there is surfaced instead of dropped (issues #240 and #879). The docs and the prompt
// state the rule for any label.
test("parseReportBlock folds or rejects a list that follows Conclusion or Why", () => {
  expect(
    parseReportBlock("Conclusion: done\n- next step\nWhy: tests pass\nBlockers: none"),
  ).toMatchObject({ conclusion: "done; next step", why: "tests pass" });
  expect(
    parseReportBlock("Conclusion: done\nWhy: tests pass\n- test a\nBlockers: none"),
  ).toMatchObject({ why: "tests pass; test a" });
  expect(
    parseReportBlock("Conclusion: done\nWhy: tests pass\n* test a\nBlockers: none"),
  ).toBeNull();
});

// Usefulness: verifies a trailing list that no parsed label owns still makes the
// block unparseable, so a block does not report success while dropping the list
// (issue #240).
test("parseReportBlock returns null when a trailing list follows the last label", () => {
  expect(parseReportBlock(`${REPORT}\nNext steps:\n- run x`)).toBeNull();
});

// Usefulness: verifies a markdown thematic break is not mistaken for a list, so
// a report that ends with a horizontal rule still parses (issue #240).
test("parseReportBlock keeps a block whose label is followed by a thematic break", () => {
  for (const rule of ["* * *", "- - -", "---"]) {
    expect(parseReportBlock(`${REPORT}\nNotes: tidy later\n${rule}`), rule).toEqual({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: "tidy later",
      deferred: null,
    });
  }
});

// Usefulness: verifies a closing sentence that opens like a list item — a
// decimal (`1.5x`), a version (`2.0`), or an arrow (`->`) — is not mistaken for
// a dropped list, so the wider #249 scan does not blank a report whose reviewer
// sentence follows the Verdict line (issue #256).
test("parseReportBlock keeps a block whose closing sentence resembles a list", () => {
  for (const line of ["1.5x faster overall.", "2.0 ships", "-> see above"]) {
    expect(parseReportBlock(`${REPORT}\nVerdict: accept\n${line}`), line).toEqual({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    });
  }
});

// Usefulness: verifies a closing sentence that opens with an emphasis run is
// not mistaken for a dropped bullet, so the wider #249 scan does not blank a
// report whose reviewer sentence follows the Verdict line (issue #259). The run
// closes on a `*` that whitespace, end of line, or a punctuation-only token
// follows, so `*Note*: x`, `*emph*.`, and `*emph*, and more` count as prose too
// (issue #267). A spaceless bullet (`*item`) still registers, so the #243
// behavior survives in the companion test.
test("parseReportBlock keeps a block whose closing sentence opens with emphasis", () => {
  for (const line of [
    "*emphasis* note",
    "*emphasis*",
    "*two words* here",
    "*Note*: x",
    "*emph*.",
    "*emph*, and more",
    "*emph*; then",
  ]) {
    expect(parseReportBlock(`${REPORT}\nVerdict: accept\n${line}`), line).toEqual({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    });
  }
});

// Usefulness: verifies a spaceless bullet is still a dropped list when the line
// holds a later ` * `, so the emphasis exclusion cannot hide the item, which
// drops it while the block still parses and `raw` stays silent (issue #259). A
// `*` closes an emphasis run only when a non-space precedes it, as CommonMark
// requires.
test("parseReportBlock returns null when a spaceless bullet holds a later spaced star", () => {
  for (const line of ["*a * b", "*item with 2 * 3 math", "*item one * item two"]) {
    expect(parseReportBlock(`${REPORT}\nNotes: x\n${line}`), line).toBeNull();
  }
});

// Usefulness: verifies a spaceless bullet whose later `*` is a wildcard or
// multiplication and a non-letter precedes it is flagged as a dropped list, not
// read as an emphasis run, so the item is not dropped with no `raw` signal
// (issue #264). The block is unparseable, so `raw` carries the item.
test("parseReportBlock returns null when a spaceless bullet holds a later non-letter star", () => {
  for (const line of ["*glob src/*.mjs", "*use 2* 3"]) {
    expect(parseReportBlock(`${REPORT}\nNotes: x\n${line}`), line).toBeNull();
  }
});

// Usefulness: verifies the narrowed rule treats an emphasis run closed after a
// non-letter as a dropped list, the stated cost of closing the silent-drop gap
// (issue #264). Blanking the report is the safe direction: the text survives in
// `raw`, whereas the silent-drop shape loses it. A letter-closed run stays prose
// in the companion test.
test("parseReportBlock returns null when an emphasis run closes after a non-letter", () => {
  for (const line of ["*see step 1* done", "*wow!* nice", "*two words,* rest"]) {
    expect(parseReportBlock(`${REPORT}\nNotes: x\n${line}`), line).toBeNull();
  }
});

// Usefulness: verifies a spaceless bullet whose later `*` a letter precedes is
// flagged as a dropped list when the close is glued to a following token that
// carries a letter, for example a glob (`*file*.mjs`, `*glob src/a*.mjs`), so
// the item is not read as an emphasis run and dropped with no `raw` signal
// (issue #267). A real emphasis run closed before a punctuation-only token
// (`*Note*: x`, `*emph*.`) stays prose in the companion test.
test("parseReportBlock returns null when a spaceless bullet closes before a joined word", () => {
  for (const line of ["*file*.mjs", "*glob src/a*.mjs"]) {
    expect(parseReportBlock(`${REPORT}\nNotes: x\n${line}`), line).toBeNull();
  }
});

// Usefulness: verifies the narrowed rule treats an emphasis run glued to a
// following token that carries a letter or an ASCII digit as a dropped list,
// the stated cost of closing the silent-drop gap (issue #267). The cost covers a
// glued word (`*self*-hosted`), a possessive (`*Claude*'s review`), an unspaced
// em dash (`*emph*—then more`), a slash (`*a*/b`), a colon with no following
// space (`*Note*:x`), and a numeric continuation (`*emph*.2`). Blanking the
// report is the safe direction: the text survives in `raw`, whereas the
// silent-drop shape loses it. A run closed before a space, end of line, or a
// punctuation-only token stays prose in the companion test.
// Usefulness: `*emph*é` pins that the letter check after the close is `\p{L}`
// and not ASCII-only. Two of the other nine shapes carry a non-ASCII apostrophe
// or em dash, and none carries a non-ASCII letter or digit, so none of them
// reaches the check where script matters (issue #291).
test("parseReportBlock returns null when an emphasis run is glued to a following word", () => {
  for (const line of [
    "*self*-hosted",
    "*Note*head",
    "*emph*text",
    "*Claude*'s review",
    "*Claude*’s review",
    "*emph*—then more",
    "*a*/b",
    "*Note*:x",
    "*emph*.2",
    "*emph*é",
  ]) {
    expect(parseReportBlock(`${REPORT}\nNotes: x\n${line}`), line).toBeNull();
  }
});

// Usefulness: pins the accepted decision for #275 and its corrected ceiling. A
// spaceless `*` bullet whose closing `*` a letter precedes, where the character
// right after the close is not a word character or `*`, and where nothing glued
// from that character on is a letter or an ASCII digit, is the same bytes as a
// real emphasis run, so the line stays prose: the report still parses and the
// bullet is dropped with no `raw` signal. Every matching line in the block drops
// this way, not only the first, so a block can lose three lines under one label
// and still parse. The gap is accepted, and the acceptance is stated in the
// `known-limit` note in src/lib/report.mjs, in docs/orchestrator-instructions.md,
// and in docs/reference/role.md. This test pins the accepted cost, so a future narrowing
// changes it on purpose.
// Usefulness: `*glob é*` and `*emph*٢` pin the two checks that the four ASCII
// shapes above never reach. The letter before the close is `\p{L}`, so a
// non-ASCII letter exempts the line, and a digit is `\d`, which is ASCII-only,
// so a non-ASCII digit exempts it too. Neither holds for the ASCII shapes, which
// is what let the prose drift (issues #290 and #291).
test("parseReportBlock leaves the accepted residual letter-star bullet as prose", () => {
  for (const line of [
    "*file*",
    "*glob src/a*",
    "*use a* b",
    "*glob src/a*, b",
    "*glob é*",
    "*emph*٢",
  ]) {
    expect(parseReportBlock(`${REPORT}\nNotes:\n${line}`), line).toEqual({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    });
  }
  // The ceiling is every matching line, under any label.
  expect(
    parseReportBlock(`${REPORT}\nNotes:\n*file*\n*glob src/a*\n*use a* b\nDeferred:\n*left*`),
  ).toMatchObject({ notes: null, deferred: null });
  expect(
    parseReportBlock(`Conclusion: done\nWhy: tests pass\nBlockers: none\n*file*`),
  ).toMatchObject({
    blockers: "none",
  });
});

// Usefulness: verifies a closing sentence that opens with an ordered marker
// followed by another list marker (`1.-x`, `1.*x`, `1.+x`) is not mistaken for a
// dropped list, so the wider #249 scan does not blank the report (issue #259).
test("parseReportBlock keeps a block whose closing sentence opens with an ordered marker", () => {
  for (const line of ["1.-x", "1.*x", "1.+x"]) {
    expect(parseReportBlock(`${REPORT}\nVerdict: accept\n${line}`), line).toEqual({
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    });
  }
});

// Usefulness: verifies a list under an earlier, shadowed occurrence of a label
// is not dropped when a later occurrence wins the label value; the whole block
// is unparseable, so the dispatch layer surfaces the list through `raw` (issue
// #249).
test("parseReportBlock returns null when a list sits under a shadowed earlier label", () => {
  expect(
    parseReportBlock(`${REPORT}\nNotes: first pass\n- dropped item\nNotes: second pass`),
  ).toBeNull();
});

// Usefulness: verifies a list after the reviewer Verdict line makes the block
// unparseable, so the list surfaces through `raw` instead of being dropped
// (issue #249, folded from the #240 review).
test("parseReportBlock returns null when a list follows the Verdict line", () => {
  expect(parseReportBlock(`${REPORT}\nVerdict: accept\n- dropped item`)).toBeNull();
});

// Usefulness: verifies the wider #249 list scan does not change which value a
// repeated label yields: the last occurrence still wins when no list appears.
test("parseReportBlock keeps last-occurrence-wins for a repeated label without a list", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: first pass\nNotes: second pass`)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: "second pass",
    deferred: null,
  });
});

// Usefulness: verifies only the last Conclusion block counts, so a verdict or
// report in earlier prose never leaks into the parsed result.
test("parseReportBlock parses only after the last Conclusion line", () => {
  const response = `Conclusion: earlier\nWhy: old\nBlockers: old\nprose\n${REPORT}`;
  expect(parseReportBlock(response)).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a missing required label inside the closing block yields
// null, while the optional labels stay optional.
test("parseReportBlock returns null when a required label is missing", () => {
  expect(parseReportBlock("Conclusion: done\nWhy: tests pass")).toBeNull();
  expect(parseReportBlock("Conclusion: done\nBlockers: none")).toBeNull();
});

// Usefulness: verifies an empty required label yields null, where an empty optional label yields a
// null field (#1269); the empty-optional test above does not cover the required branch.
test("parseReportBlock returns null when a required label has an empty value", () => {
  expect(parseReportBlock("Conclusion: done\nWhy:\nBlockers: none")).toBeNull();
  expect(parseReportBlock("Conclusion: done\nWhy: ok\nBlockers:")).toBeNull();
});

// Usefulness: verifies a response without a Conclusion line yields null.
test("parseReportBlock returns null without a Conclusion line", () => {
  expect(parseReportBlock("Why: tests pass\nBlockers: none")).toBeNull();
});

// Usefulness: verifies label matching is case-insensitive, including the new
// optional labels.
test("parseReportBlock matches labels case-insensitively", () => {
  expect(
    parseReportBlock(
      "conclusion: done\nWHY: tests pass\nblockers: none\nchecks: npm test\nnotes: later\ndeferred: out",
    ),
  ).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "npm test",
    notes: "later",
    deferred: "out",
  });
});

// Usefulness: verifies the verdict word parses case-insensitively so `Accept`
// from a real model does not collapse to `unknown`.
test("parseVerdict parses the verdict word case-insensitively", () => {
  expect(parseVerdict(`${REPORT}\nVerdict: accept`)).toBe("accept");
  expect(parseVerdict(`${REPORT}\nVerdict: Accept`)).toBe("accept");
  expect(parseVerdict(`${REPORT}\nVerdict: reject`)).toBe("reject");
});

// Usefulness: verifies a separated clause after the verdict word (the
// live-model shape that parsed as unknown) still yields that word.
test("parseVerdict keeps a verdict followed by a separated clause", () => {
  expect(parseVerdict(`${REPORT}\nVerdict: reject — the reviewed state does not pass.`)).toBe(
    "reject",
  );
});

// Usefulness: verifies a verdict word closed by the sentence period the
// prompt's own example invites still parses to that word.
test("parseVerdict strips a trailing sentence period", () => {
  expect(parseVerdict(`${REPORT}\nVerdict: accept.`)).toBe("accept");
  expect(parseVerdict(`${REPORT}\nVerdict: reject.`)).toBe("reject");
});

// Usefulness: verifies a line that names both verdicts does not collapse to the
// first word, with or without the punctuation separator.
test("parseVerdict yields unknown when both verdicts are named", () => {
  for (const line of ["accept or reject", "accept, reject", "accept — or reject"]) {
    expect(parseVerdict(`${REPORT}\nVerdict: ${line}`), line).toBe("unknown");
  }
});

// Usefulness: verifies prose between a Verdict line and the block keeps the verdict unknown.
test("parseVerdict ignores a Verdict line outside the closing block", () => {
  expect(parseVerdict(`Verdict: accept\nEarlier narration.\n\n${REPORT}`)).toBe("unknown");
});

// Usefulness: verifies a lone Verdict line above Conclusion yields its accept, so no accept is lost (issue #1793).
test("parseVerdict reads a lone Verdict line directly above Conclusion", () => {
  expect(parseVerdict(`Verdict: accept\n\n${REPORT}`)).toBe("accept");
  expect(parseVerdict(`Verdict: reject\n${REPORT}`)).toBe("reject");
});

// Usefulness: verifies a fenced or repeated Verdict line above Conclusion still yields unknown (issue #1793).
test("parseVerdict keeps a fenced or repeated Verdict line above Conclusion out", () => {
  expect(parseVerdict(["```", "Verdict: accept", "```", "", REPORT].join("\n"))).toBe("unknown");
  expect(parseVerdict(`Verdict: accept\n\nEarlier note.\n\nVerdict: reject\n\n${REPORT}`)).toBe(
    "unknown",
  );
});

// Usefulness: verifies a fenced Verdict line directly above Conclusion stays out, so the fence guard holds (issue #1793).
test("parseVerdict keeps a Verdict line inside a fence above Conclusion out", () => {
  const fenced = [
    "```",
    "Verdict: accept",
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "```",
  ];
  expect(parseVerdict(fenced.join("\n"))).toBe("unknown");
});

// Usefulness: #1909: a fenced task quotation never supplies a report value, so the parser skips its Conclusion line.
test("parseReportBlock keeps a fenced Conclusion quotation out of the block", () => {
  const quoted = [
    "I was given this task:",
    "```",
    "Conclusion: TASK-LABEL-CONCLUSION-710",
    "Why: TASK-LABEL-WHY-710",
    "Blockers: none",
    "Checks: TASK-LABEL-CHECKS-710",
    "```",
    "",
    "I created dispatch-marker.txt and no notes.txt.",
  ].join("\n");
  expect(parseReportBlock(quoted)).toBeNull();
});

// Usefulness: #1909: a fenced quotation after the block never overrides a real label value.
test("parseReportBlock keeps a fenced quotation after the block out of every label", () => {
  const response = [
    "Conclusion: created dispatch-marker.txt",
    "Why: the turn wrote the file",
    "Blockers: none",
    "Checks: created the file",
    "",
    "```",
    "Conclusion: TASK-LABEL-CONCLUSION-710",
    "Why: TASK-LABEL-WHY-710",
    "Blockers: none",
    "Checks: TASK-LABEL-CHECKS-710",
    "```",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    conclusion: "created dispatch-marker.txt",
    why: "the turn wrote the file",
    checks: "created the file",
  });
});

// Usefulness: #1909: a fenced label inside the block never replaces the real label value.
test("parseReportBlock keeps a fenced label inside the block out of its value", () => {
  const response = [
    "Conclusion: created dispatch-marker.txt",
    "Why: the turn wrote the file",
    "Blockers: none",
    "```",
    "Why: TASK-LABEL-WHY-710",
    "```",
    "Checks: created the file",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "the turn wrote the file",
    checks: "created the file",
  });
});

// Usefulness: #1909: a fenced verdict never overrides the real verdict, in either direction.
test("parseVerdict keeps a fenced verdict after the real verdict out", () => {
  const response = (verdict, quoted) =>
    [
      "Conclusion: done",
      "Why: ok",
      "Blockers: none",
      "Checks: ran",
      `Verdict: ${verdict}`,
      "",
      "```",
      `Verdict: ${quoted}`,
      "```",
    ].join("\n");
  expect(parseVerdict(response("reject", "accept"))).toBe("reject");
  expect(parseVerdict(response("accept", "reject"))).toBe("accept");
});

// Usefulness: #1909: a response whose only verdict sits in a fence has no verdict.
test("parseVerdict yields unknown when only a fenced verdict exists", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: ran",
    "```",
    "Verdict: accept",
    "```",
  ].join("\n");
  expect(parseVerdict(response)).toBe("unknown");
});

// Usefulness: #1909: a fenced accept never passes the acceptance gate after a real reject.
test("acceptanceFailure refuses a fenced accept after a real reject", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: ran",
    "Verdict: reject",
    "",
    "```",
    "Verdict: accept",
    "```",
  ].join("\n");
  expect(acceptanceFailure(response)).toBe("verdict");
  expect(parseReportBlock(response).checks).toBe("ran");
});

// Usefulness: verifies a Verdict line inside the block beats one above it, so the last line wins (issue #1793).
test("parseVerdict keeps the Verdict line inside the block over one above it", () => {
  expect(parseVerdict(`Verdict: accept\n\n${REPORT}\nVerdict: reject`)).toBe("reject");
  expect(parseVerdict(`Verdict: reject\n\n${REPORT}\nVerdict: accept`)).toBe("accept");
});

// Usefulness: verifies a response without a Verdict line yields unknown.
test("parseVerdict yields unknown without a Verdict line", () => {
  expect(parseVerdict("looks fine, but no verdict line here")).toBe("unknown");
});

const MALFORMED_SHAPES = [
  "1.Conclusion: c\n2.Why: w\n3.Blockers: none",
  "1) Conclusion: c\nWhy: w\nBlockers: none",
  "1)Conclusion: c\nWhy: w\nBlockers: none",
  "-Conclusion: c\n-Why: w\n-Blockers: none",
  "- Conclusion: c\n- Why: w\n- Blockers: none",
  "*Conclusion*: c\nWhy: w\nBlockers: none",
  "**Conclusion**: c\n**Why**: w\n**Blockers**: none",
  "### Conclusion: c\nWhy: w\nBlockers: none",
  "###Conclusion: c\nWhy: w\nBlockers: none",
  "> Conclusion: c\n> Why: w\n> Blockers: none",
  ">Conclusion: c\nWhy: w\nBlockers: none",
  "  Conclusion: c\n  Why: w\n  Blockers: none",
  "Conclusion: c\nWhy: w\nBlockers:\n- one\n- two",
  "Conclusion: c\nWhy: w\nBlockers: none\n1.Deferred: x",
  "Conclusion: c\nWhy: w\nBlockers: none\n**Verdict**: reject",
  "Conclusion: c\nWhy: w\nBlockers: none\n1.Verdict: reject",
  "Conclusion: c\nWhy: w",
  "Verdict: reject",
  "  - 1.Verdict: accept",
  "a.Conclusion: c\nb.Why: w\nc.Blockers: none",
  "a) Verdict: accept",
  "(a) Conclusion: c",
  "Step one. Conclusion: c",
  "see Verdict: reject",
  "x**Why**: w",
  "text conclusion : c",
  REPORT,
  `${REPORT}\nVerdict: accept`,
];

// The origin/main result for each malformed shape: report, verdict, and acceptance.
const MALFORMED_RESULTS = [
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [
    { conclusion: "c", why: "w", blockers: "one; two", checks: null, notes: null, deferred: null },
    "unknown",
    false,
  ],
  [null, "unknown", false],
  [
    { conclusion: "c", why: "w", blockers: "none", checks: null, notes: null, deferred: null },
    "unknown",
    false,
  ],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [null, "unknown", false],
  [
    {
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    },
    "unknown",
    false,
  ],
  [
    {
      conclusion: "done",
      why: "tests pass",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: null,
    },
    "accept",
    false,
  ],
];

// Usefulness: ties the closing-block attempt rule to the parser (issue #449): whenever the parser sees a closing block or treats a label line as part of one, the response counts as an attempt, so a malformed final report is never replaced by an earlier one.
test("hasClosingBlockAttempt holds for every malformed or parseable closing block shape", () => {
  for (const shape of MALFORMED_SHAPES) {
    expect(hasClosingBlockAttempt(shape), shape).toBe(true);
  }
});

// Usefulness: keeps late prose, which is no report, outside the attempt rule so the earlier block still recovers (issue #449).
test("hasClosingBlockAttempt is false for prose and lists with no label", () => {
  for (const prose of [
    "Noted the late event.",
    "- one\n- two",
    "1. first\n2. second",
    "Conclusions follow later",
    "The conclusion is none yet.",
    "Notes about the verdict",
  ]) {
    expect(hasClosingBlockAttempt(prose), prose).toBe(false);
  }
});

// Usefulness: verifies a plain heading report counts as an attempt, so a final plain heading block
// is never replaced by an earlier colon block (issue #1989).
test("hasClosingBlockAttempt holds for a plain heading report", () => {
  for (const shape of [
    "Conclusion\ndone\n\nWhy\nok\n\nBlockers\nnone",
    "Conclusion\ndone\nWhy\nok\nBlockers\nnone",
    "Conclusion: done\nWhy: ok\nBlockers: none\nNotes\nsample",
  ]) {
    expect(hasClosingBlockAttempt(shape), shape).toBe(true);
  }
});

// Usefulness: verifies a final plain heading block wins over an earlier colon block in one
// response, so the last closing block governs whatever its label form (issue #1989).
test("parseReportBlock reads a final plain heading block after a colon block", () => {
  const response = [
    "Conclusion: stale",
    "Why: stale",
    "Blockers: none",
    "",
    "Conclusion",
    "fresh",
    "",
    "Why",
    "fresh",
    "",
    "Blockers",
    "none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ conclusion: "fresh", why: "fresh" });
});

// Usefulness: verifies a lone label line inside a fence or in prose is no closing block attempt, so
// a later non-closing message never replaces the completed report (issue #1989).
test("hasClosingBlockAttempt is false for a lone label line outside a closing block", () => {
  for (const prose of [
    "The run printed:\n```\nChecks\n- a\n```",
    "I read the labels:\n\nChecks\n\nThe gate is green.",
    "The format lists:\n\nNotes\nDeferred\n\nThat is all.",
  ]) {
    expect(hasClosingBlockAttempt(prose), prose).toBe(false);
  }
});

// Usefulness: verifies a shell pipeline stays part of a plain heading value, so an accept keeps its
// Checks line (issue #1989).
test("acceptanceFailure accepts a plain heading report with a pipeline Checks line", () => {
  const response = [
    "Conclusion",
    "done",
    "",
    "Why",
    "ok",
    "",
    "Blockers",
    "none",
    "",
    "Checks",
    "node scripts/check.mjs | Select-Object -First 5",
    "",
    "Verdict: accept",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    checks: "node scripts/check.mjs | Select-Object -First 5",
  });
  expect(acceptanceFailure(response)).toBeNull();
});

// Usefulness: verifies a table directly under a plain heading label keeps the block unparseable,
// as origin/main rejects a table anywhere in the block (issue #1989).
test("parseReportBlock keeps a table under a plain heading label unparseable", () => {
  const underOptional = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Notes",
    "| Check | Result |",
    "| --- | --- |",
    "| tests | pass |",
  ].join("\n");
  const underRequired = [
    "Conclusion",
    "done",
    "| Check | Result |",
    "| --- | --- |",
    "",
    "Why: ok",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(underOptional)).toBeNull();
  expect(parseReportBlock(underRequired)).toBeNull();
});

// Usefulness: verifies every malformed parser fixture keeps its origin/main report, verdict, and
// acceptance result, so bold handling changes no fail-closed shape (issue #1483).
test("parseReportBlock keeps the origin/main result for every malformed fixture", () => {
  MALFORMED_SHAPES.forEach((shape, index) => {
    const [report, verdict, accepted] = MALFORMED_RESULTS[index];
    expect(parseReportBlock(shape), shape).toEqual(report);
    expect(parseVerdict(shape), shape).toBe(verdict);
    expect(acceptanceFailure(shape) === null, shape).toBe(accepted);
  });
});

// Usefulness: verifies a spaceless bullet under an empty Checks line never supplies the Checks
// text that an accept needs, while a `- ` item does (issues #218 and #846).
test("acceptanceFailure never accepts from a folded spaceless bullet", () => {
  const review = (list) => `${REPORT}\nVerdict: accept\nChecks:\n${list}`;
  expect(acceptanceFailure(review("-item"))).not.toBeNull();
  expect(acceptanceFailure(review("*item"))).not.toBeNull();
  expect(acceptanceFailure(review("1.item"))).not.toBeNull();
  expect(acceptanceFailure(review("-\titem"))).not.toBeNull();
  expect(acceptanceFailure(review("- item"))).not.toBeNull();
  expect(acceptanceFailure(review("- npm test passed"))).toBeNull();
});

// Usefulness: pins the one shared acceptance rule that the accept gate reads to pick its refusal
// message, so the verdict and Checks checks cannot drift from acceptanceFailure (issue #814).
test("acceptanceFailure names the failing acceptance check or null", () => {
  expect(acceptanceFailure(`${REPORT}\nVerdict: reject\nChecks: npm test passed`)).toBe("verdict");
  expect(acceptanceFailure(`${REPORT}\nVerdict: accept\nChecks:`)).toBe("checks");
  expect(acceptanceFailure(`${REPORT}\nVerdict: accept\nChecks: npm test passed`)).toBeNull();
});

// Usefulness: verifies a prose heading line and the `- ` list directly under it, set apart from the
// preceding label by a blank line, fold into that label's value, so a worker that writes a
// sub-heading with a list between two labels still yields a report instead of null (issue #898).
test("parseReportBlock folds a prose heading and its list into the preceding label", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: tests pass\n\nDesign settled in ADR 0031:\n- **Non-limit failure:** a\n- **Pagination:** b\n\nBlockers: none",
    ),
  ).toEqual({
    conclusion: "done",
    why: "tests pass; Design settled in ADR 0031: **Non-limit failure:** a; **Pagination:** b",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n\nHeading\n- a\n  - b`)).toMatchObject({
    notes: "Heading: a, b",
  });
});

// Usefulness: verifies a bold heading line and its dash list fold into the label above (issue
// #1367). The bold item leads stay as text, so the observed worker shape yields a report instead
// of null. No other test covers a bold heading.
test("parseReportBlock folds a bold heading and its list into the preceding label", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: the checks pass\n- **Unit:** pass\n- **Lint:** clean\n\n**Reviewer notes.**\n- **Eight-page ceiling:** a\n- **Continuation:** b\n\nBlockers: none",
    ),
  ).toEqual({
    conclusion: "done",
    why: "the checks pass; **Unit:** pass; **Lint:** clean; **Reviewer notes.**: **Eight-page ceiling:** a; **Continuation:** b",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a bold heading outside the fold rule stays unparseable (issue #1367).
// A later repeat of the folded label still wins, so no text drops without a `raw` signal. A bold
// report label there is a label now, so its list folds (issue #1483).
test("parseReportBlock returns null for a bold heading outside the fold rule", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: x\n\n**Notes:** a\n- b`)).toMatchObject({
    notes: "a; b",
  });
  for (const tail of [
    "Notes: x\n\n**Heading**\n- a\n\nNotes: later",
    "Notes: x\n\n**bold** note\n- a",
    "Verdict: accept\n\n**Heading**\n- a",
    "Notes: x\n\n**Heading**\n\n- a",
    "Notes: x\n\n**Heading**\n1. a",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`), tail).toBeNull();
  }
});

// Usefulness: verifies one blank line does not break the fold of a `- ` list under a label.
// This is the shape a Claude worker wrote, so the block yields a report instead of null.
// No other test covers this shape (issue #1348).
test("parseReportBlock folds a dash list that one blank line sets apart from its label", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: keep this\n\n- item one\n- item two`)).toMatchObject({
    notes: "keep this; item one; item two",
  });
  // An empty label takes the list alone, and the shape works on the last label.
  expect(parseReportBlock(`${REPORT}\nNotes:\n\n- item one`)).toMatchObject({
    notes: "item one",
  });
  expect(parseReportBlock(`${REPORT}\nNotes: keep this\n\n- item one`)).toMatchObject({
    notes: "keep this; item one",
  });
  // A later label ends the fold, a sub-item joins its parent, and a CRLF response folds.
  expect(
    parseReportBlock(`${REPORT}\nNotes: keep this\n\n- item one\nDeferred: later`),
  ).toMatchObject({ notes: "keep this; item one", deferred: "later" });
  expect(parseReportBlock(`${REPORT}\nNotes: keep this\n\n- item one\n  - sub`)).toMatchObject({
    notes: "keep this; item one, sub",
  });
  expect(
    parseReportBlock("Conclusion: done\r\nWhy: keep this\r\n\r\n- item one\r\nBlockers: none"),
  ).toMatchObject({ why: "keep this; item one", blockers: "none" });
});

// Usefulness: verifies two blank lines, a star bullet, and a repeated label stay unparseable (#1348).
test("parseReportBlock returns null for a list outside the one-blank-line fold", () => {
  for (const tail of [
    "Notes: value\n\n\n- a",
    "Notes: value\n\n* a",
    "Notes: value\n\n- a\n\nNotes: later",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`), tail).toBeNull();
  }
});

// Usefulness: verifies the issue #2005 shape keeps both dash lists and the prose line, so no report is null.
test("parseReportBlock folds a second dash list and its prose line under one label", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- **Tests:** pass",
    "- **Lint:** clean",
    "",
    "What changed:",
    "",
    "- **1:** the parser folds",
    "- **2:** the prompt states it",
    "",
    "Blockers: none",
    "Checks: npm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "**Tests:** pass; **Lint:** clean; What changed: **1:** the parser folds; **2:** the prompt states it",
  });
});

// Usefulness: verifies the issue #2069 shape 1 parses, so a prose paragraph with no list followed
// by a prose lead and its dash list keeps the whole report instead of returning null. No other test
// covers two prose sections under one label.
test("parseReportBlock folds a prose paragraph with no list and a later prose lead", () => {
  const response = [
    "Conclusion: done",
    "Why: tests pass",
    "- **Tests:** pass",
    "- **Lint:** clean",
    "",
    "The parser now folds this paragraph.",
    "",
    "The next section follows:",
    "",
    "- first",
    "- second",
    "",
    "Blockers: none",
    "Checks: npm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "done",
    why: "tests pass; **Tests:** pass; **Lint:** clean; The parser now folds this paragraph.; The next section follows: first; second",
    blockers: "none",
    checks: "npm test",
    notes: "none",
    deferred: "none",
  });
});

// Usefulness: verifies the issue #2069 shape 2 parses, so a two-line prose paragraph, a prose lead
// with its dash list, and a trailing prose line keep the report instead of returning null.
test("parseReportBlock folds a two-line prose paragraph and a later prose lead", () => {
  const response = [
    "Conclusion: done",
    "",
    "The first prose line holds a finding.",
    "The second prose line completes it.",
    "",
    "The evidence follows:",
    "",
    "- **Unit:** pass",
    "- **Lint:** clean",
    "",
    "A closing prose line.",
    "",
    "Why: tests pass",
    "",
    "Blockers: none.",
    "",
    "Checks: npm test",
    "",
    "Notes:",
    "- one",
    "- two ending in a colon",
    "  - nested one",
    "  - nested two",
    "- three",
    "",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion:
      "done; The first prose line holds a finding. The second prose line completes it.; The evidence follows: **Unit:** pass; **Lint:** clean; A closing prose line.",
    why: "tests pass",
    blockers: "none.",
    checks: "npm test",
    notes: "one; two ending in a colon, nested one, nested two; three",
    deferred: "none",
  });
});

// Usefulness: verifies the issue #2069 fold keeps main's value for wrapped, nested, inline, and
// cross-label inputs, so the new section rule changes no shape that main already parses. The
// expected values were read from main at b8b2f17d.
test("parseReportBlock keeps main's values for wrapped, nested, inline, and cross-label inputs", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy: first line\n  second line\nBlockers: none"),
  ).toEqual({
    conclusion: "done",
    why: "first line",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- a\n  - b\n    - c\nBlockers: none"),
  ).toMatchObject({ why: "a, b, c" });
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: ok\nBlockers: none\nChecks: npm test\nNotes: n\nDeferred: d",
    ),
  ).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: "npm test",
    notes: "n",
    deferred: "d",
  });
  expect(
    parseReportBlock(
      "Conclusion: done\nBlockers: none\nChecks: npm test\nNotes: none\nDeferred: none\nWhy: ok",
    ),
  ).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: "npm test",
    notes: "none",
    deferred: "none",
  });
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: reason\n\nA prose paragraph.\n\nBlockers: none\nChecks: x",
    ),
  ).toMatchObject({ why: "reason" });
});

// Usefulness: verifies the issue #2069 shape keeps the section boundary rule, so two blank lines or
// no blank line before a prose lead under the paragraph still refuse the dropped dash list.
test("parseReportBlock returns null for a prose section outside the one-blank-line run", () => {
  for (const tail of [
    "Notes: keep\n\nA paragraph.\n\n\nA lead:\n- a",
    "Notes: keep\n\nA paragraph.\nA lead:\n- a",
    "Notes: keep\n\nA paragraph.\n\nA lead:\n1. a",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`), tail).toBeNull();
  }
});

// Usefulness: verifies the issue #2069 shape 3 keeps main's null, because the parser reads from the
// last Conclusion line and the labels above it never join the block.
test("parseReportBlock returns null for the issue #2069 reordered block", () => {
  const response = [
    "The run is verified.",
    "",
    "Blockers: none.",
    "Checks: npm test",
    "Notes: -",
    "Deferred: none",
    "",
    "**Conclusion:** the tests pass.",
    "",
    "**Why:** npm test exited 0.",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies two leading plain labels above a final Conclusion keep main's null, as in
// main.
test("parseReportBlock returns null for two leading labels above the final Conclusion", () => {
  expect(
    parseReportBlock("Blockers: none\nChecks: npm test\n\nConclusion: done\nWhy: ok"),
  ).toBeNull();
});

// Usefulness: verifies a stale Blockers and Checks above an explicit Conclusion keep main's null
// for this two-label draft.
test("parseReportBlock returns null for a stale draft above an explicit Conclusion", () => {
  expect(
    parseReportBlock("Blockers: stale\nChecks: stale checks\n\nConclusion: done\nWhy: ok"),
  ).toBeNull();
});

// Usefulness: verifies a stale Blockers and Checks above an inferred prose conclusion keep main's
// null.
test("parseReportBlock returns null for a stale draft above an inferred conclusion", () => {
  expect(
    parseReportBlock(
      "Blockers: stale\nChecks: stale checks\n\nThe final result.\n\nWhy: ok\nBlockers: none",
    ),
  ).toBeNull();
});

// Usefulness: verifies the issue #2069 fold stays on the shapes it names, so trailing prose after
// two bare dash lists with no prose lead stays unparseable as it does in main.
test("parseReportBlock returns null for trailing prose after bare dash sections", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: x\n- a\n\n- b\n\nTrailing prose.`)).toBeNull();
});

// Usefulness: verifies a two-line trailing paragraph in the issue #2069 run joins its lines with a
// space, so the documented paragraph fold holds for the trailing section of shape 2.
test("parseReportBlock folds a two-line trailing paragraph in the issue #2069 run", () => {
  const response = [
    "Conclusion: done",
    "",
    "A leading paragraph.",
    "",
    "Evidence:",
    "- a",
    "",
    "The first trailing line.",
    "The second trailing line.",
    "",
    "Why: ok",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion:
      "done; A leading paragraph.; Evidence: a; The first trailing line. The second trailing line.",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a Markdown horizontal rule never starts the issue #2069 run, so the head
// keeps main's null when a later evidence list follows it. A thematic break is no prose paragraph.
test("parseReportBlock returns null for a horizontal rule before a prose lead and list", () => {
  for (const rule of ["---", "- - -", "***", "___"]) {
    expect(
      parseReportBlock(`${REPORT}\nNotes: keep\n\n${rule}\n\nEvidence:\n- a`),
      rule,
    ).toBeNull();
  }
});

// Usefulness: verifies the issue #2069 run starts only on real plain prose lines, so a Setext
// heading, a pipe row, a table, a heading, a block quote, a numbers-only line, and a trailing pipe
// keep main's null when an evidence list follows.
test("parseReportBlock returns null for Markdown structure before an evidence list", () => {
  for (const [name, block] of [
    ["setext equals", "Test results\n==="],
    ["setext dash", "Test results\n---"],
    ["pipe row", "| a | b |"],
    ["table", "| a | b |\n| --- | --- |"],
    ["heading", "# Test results"],
    ["quote", "> Test results"],
    ["indent four", "    Test results"],
    ["numbers only", "12345"],
    ["trailing pipe", "a | b |"],
    ["details", "<details>\n<summary>Details</summary>\n\nThe body.\n</details>"],
    ["link reference", "[label]: https://example.com"],
    ["html comment", "<!-- a comment -->"],
    ["emphasis only", "*emphasis*"],
  ]) {
    const response = `Conclusion: done\nWhy: ok\nNotes: keep\n\n${block}\n\nEvidence:\n- a\nBlockers: none`;
    expect(parseReportBlock(response), name).toBeNull();
  }
});

// Usefulness: verifies a fenced block before an evidence list keeps main's fold, because the block
// blanking removes the fenced lines and the ordinary section rule reads the list.
test("parseReportBlock keeps main's fold for a fenced block before an evidence list", () => {
  const response =
    "Conclusion: done\nWhy: ok\nNotes: keep\n\n```\nTest results\n```\n\nEvidence:\n- a\nBlockers: none";
  expect(parseReportBlock(response)).toMatchObject({ notes: "keep; Evidence: a" });
});

// Usefulness: verifies a run whose paragraphs hold inline code, a link, a path, a number start, and
// a first-word colon still parses, because each opening line starts with a letter or a digit.
test("parseReportBlock folds plain prose with inline markup and a first-word colon", () => {
  for (const paragraph of [
    "See `npm test` and the log.",
    "Read the [guide](https://example.com) first.",
    "The path is C:/repo/src/report.mjs.",
    "2026 results are in.",
    "Details: the run holds two sections.",
    "Details:",
  ]) {
    const response = `Conclusion: done\nWhy: ok\nNotes: keep\n\n${paragraph}\n\nEvidence:\n- a\nBlockers: none`;
    expect(parseReportBlock(response), paragraph).toMatchObject({
      notes: `keep; ${paragraph}; Evidence: a`,
    });
  }
});

// Usefulness: verifies a later two-line paragraph followed by a separate bare dash list keeps main's null, so no later-paragraph rule is general.
test("parseReportBlock returns null for a later paragraph followed by a bare dash list", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Notes: keep",
    "",
    "An opening paragraph.",
    "",
    "A lead:",
    "- a",
    "",
    "A trailing line one.",
    "A trailing line two.",
    "",
    "- b",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies a two-line paragraph followed by a bare dash list and no prose lead keeps
// main's null, because the issue #2069 run needs a plain prose lead with its dash list.
test("parseReportBlock returns null for a paragraph followed by a bare dash list", () => {
  const response =
    "Conclusion: done\nWhy: ok\nNotes: keep\n\nA paragraph line.\nA second line.\n\n- a\nBlockers: none";
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies a bold lead after a plain paragraph does not start the issue #2069 run, as
// in main, so the dash list under it stays unparseable.
test("parseReportBlock returns null for a bold lead after a plain paragraph", () => {
  expect(
    parseReportBlock(`${REPORT}\nNotes: keep\n\nA paragraph.\n\n**Evidence**\n- a`),
  ).toBeNull();
});

// Usefulness: records main's behavior for an earlier draft's lone Blockers line: it joins the block
// when only blank lines separate it from the final Conclusion, so this change makes no guarantee
// about an earlier draft.
test("parseReportBlock reads a lone Blockers line above the final Conclusion", () => {
  expect(parseReportBlock("Blockers: stale\n\nConclusion: final\nWhy: ok")).toMatchObject({
    blockers: "stale",
    conclusion: "final",
  });
});

// Usefulness: verifies a repair cannot restore a Checks value from an earlier block, as main refuses
// it (issue #2069 review). The final block holds only Conclusion and Why.
test("a repair cannot restore Checks from an earlier block", () => {
  const original = [
    "Conclusion: earlier",
    "Why: earlier",
    "Blockers: none",
    "Checks: npm test passed",
    "",
    "Conclusion: done",
    "Why: ok",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test passed",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(false);
});

// The issue #2069 reordered block: four labels above a final Conclusion and Why.
const REORDERED_BLOCK = [
  "Blockers: none.",
  "Checks: npm test",
  "Notes: -",
  "Deferred: none",
  "",
  "**Conclusion:** the tests pass.",
  "",
  "**Why:** npm test exited 0.",
].join("\n");

// Usefulness: verifies the issue #2069 shape 3 repair does not match when it restores a substantive
// value, which is the issue's second branch. The original parse reads from the last Conclusion line
// and holds only Conclusion and Why; an absent label may gain only a `none` finding, and this repair
// restores `Checks: npm test`, which the matcher refuses.
test("a repair of the issue #2069 shape 3 does not match", () => {
  const repairedResponse = [
    "Conclusion: the tests pass.",
    "Why: npm test exited 0.",
    "Blockers: none.",
    "Checks: npm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(REORDERED_BLOCK, repairedResponse, report)).toBe(false);
});

// Usefulness: verifies a repair of the issue #2069 shape 3 matches when it supplies `none` for all
// four absent labels. The fixture's parsed block holds only Conclusion and Why; its Checks line is
// `npm test` and its Notes line is `-` above the final Conclusion, and the repair replaces both.
test("a repair of the issue #2069 shape 3 matches when it supplies none for the absent labels", () => {
  const repairedResponse = [
    "Conclusion: the tests pass.",
    "Why: npm test exited 0.",
    "Blockers: none",
    "Checks: none",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(REORDERED_BLOCK, repairedResponse, report)).toBe(true);
});

// Usefulness: verifies a repair may drop a wordless Notes dash as main allows, so the repair match
// keeps main's inherited comparison for a value that holds no word.
test("a repair drops a wordless Notes dash as main does", () => {
  const original = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test",
    "Notes: -",
    "Deferred: none",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(true);
});

// Usefulness: verifies a repair may change a wordless Notes dash to none as main allows, so the
// inherited comparison still accepts the sole word none.
test("a repair changes a wordless Notes dash to none as main does", () => {
  const original = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test",
    "Notes: -",
    "Deferred: none",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(true);
});

// Usefulness: verifies a star-list repair that drops a dash placeholder matches as main allows, so
// the repair match keeps main's content comparison when the parser drops the star list.
test("a star-list repair that drops a dash placeholder matches as main does", () => {
  const original = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks:",
    "* npm test failed",
    "Notes: -",
  ].join("\n");
  const repairedResponse = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Checks: npm test failed",
    "Notes:",
  ].join("\n");
  const report = parseReportBlock(repairedResponse);
  expect(report).not.toBeNull();
  expect(repairedReportMatches(original, repairedResponse, report)).toBe(true);
});

// Usefulness: verifies a response with no Conclusion line still parses when plain prose supplies
// the conclusion, so the worker prompt must not claim it has no block (issue #2069 review).
test("parseReportBlock takes prose above the first label as Conclusion without a Conclusion line", () => {
  expect(parseReportBlock("Done.\n\nBlockers: none\nWhy: ok\nChecks: x")).toMatchObject({
    conclusion: "Done.",
    why: "ok",
    blockers: "none",
    checks: "x",
  });
});

// Usefulness: verifies a second dash run after one blank line joins the value, the #2005 replay row.
test("parseReportBlock folds a second dash list that one blank line sets apart", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: keep this\n\n- item one\n\n- item two`)).toMatchObject(
    {
      notes: "keep this; item one; item two",
    },
  );
});

// Usefulness: verifies a second run refuses two blank lines, an ordered list, a repeat, and a label prose.
test("parseReportBlock returns null for a second dash list outside the fold", () => {
  for (const tail of [
    "Notes: value\n- a\n\n\n- b",
    "Notes: value\n- a\n\n1. b",
    "Notes: value\n- a\n\n- b\n\nNotes: later",
    "Notes: value\n- a\n\nSee the Notes: line\n\n- b",
    "Notes: value\n- a\n\n- b\nVerdict: reject\n- c",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`), tail).toBeNull();
  }
});

// Usefulness: verifies one blank line between a plain prose line and its dash list folds as #2005 needs.
test("parseReportBlock folds a dash list one blank line under a plain prose line", () => {
  expect(parseReportBlock(`${REPORT}\nNotes:\n\nSummary:\n\n- a\n- b`)).toMatchObject({
    notes: "Summary: a; b",
  });
  expect(parseReportBlock(`${REPORT}\nNotes: keep\n\n**Heading**\n\n- a`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nNotes: keep\n\nSummary:\n\n1. a`)).toBeNull();
});

// Usefulness: verifies the prose fold keeps a following Verdict line, so a review accept stays readable.
test("parseReportBlock keeps a Verdict line after a folded prose list", () => {
  const response = `${REPORT}\nChecks:\n\nEvidence:\n\n- a\nVerdict: accept`;
  expect(parseReportBlock(response)).toMatchObject({ checks: "Evidence: a" });
  expect(parseVerdict(response)).toBe("accept");
});

// Usefulness: verifies every bare dash section after one blank line keeps its items, as #2005 records.
test("parseReportBlock folds three dash lists under one label", () => {
  const response = ["Conclusion: done", "Why:", "- a", "", "- b", "", "- c", "Blockers: none"].join(
    "\n",
  );
  expect(parseReportBlock(response)).toMatchObject({ why: "a; b; c" });
});

// Usefulness: verifies two blank lines before a prose lead refuse its blank-separated list, as origin/main did.
test("parseReportBlock returns null for two blanks before a prose lead", () => {
  const response = [
    "Conclusion: done",
    "Why: x",
    "",
    "",
    "Evidence:",
    "",
    "- a",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies a prose lead directly after a folded list needs its own blank line, as origin/main did.
test("parseReportBlock returns null for a prose lead with no blank line above it", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "Evidence:",
    "",
    "- b",
    "Next lead:",
    "",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies a prose lead section adds a third dash run under one label, as #2005 records.
test("parseReportBlock folds a third dash run after a prose lead", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "- b",
    "",
    "Evidence:",
    "",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ why: "a; b; Evidence: c" });
});

// Usefulness: verifies a prose-lead chain keeps every dash run, because origin/main kept them.
test("parseReportBlock folds a third dash run in a prose chain", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "Evidence:",
    "- b",
    "Next lead:",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ why: "a; Evidence: b; Next lead: c" });
});

// Usefulness: verifies two blank-separated prose subsections keep all three runs, as origin/main did.
test("parseReportBlock folds two prose subsections after an initial dash run", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "Evidence:",
    "- b",
    "",
    "Next:",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ why: "a; Evidence: b; Next: c" });
});

// Usefulness: verifies an ordered initial run leaves the prose subsections room to fold, as origin/main did.
test("parseReportBlock folds two prose subsections after an ordered run", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "1. a",
    "",
    "Evidence:",
    "- b",
    "",
    "Next:",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ why: "a; Evidence: b; Next: c" });
});

// Usefulness: verifies a whole-line bold lead starts a section, as origin/main accepts it as a lead.
test("parseReportBlock folds a whole-line bold lead as a section", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "- b",
    "",
    "**Bold lead**",
    "- c",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ why: "a; b; **Bold lead**: c" });
});

// Usefulness: verifies a table inside a section dash item still refuses the block, as the table rule states.
test("parseReportBlock returns null for a table inside a section dash item", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "- | a |",
    "  | - |",
    "Blockers: none",
  ].join("\n");
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies the shapes that stay unparseable next to the #898 rule: no blank line before
// the prose, no prose heading, prose after another prose line, prose after the `Verdict:` line, and
// a repeat of the label that took the heading list, so no list drops without a `raw` signal.
test("parseReportBlock returns null for a prose and list shape outside the heading rule", () => {
  for (const tail of [
    "Notes: x\nHeading:\n- a",
    "Notes: x\n\n\n- a",
    "Notes: x\n\nprose one\nHeading:\n- a",
    "Verdict: accept\n\nHeading:\n- a",
    "Notes: x\n\nHeading:\n- a\n\nNotes: later",
    "Notes: x\n\nHeading:\n* a",
    "Notes: x\n\nHeading:\n1. a",
    "Checks: x\n\nHeading:\n1. a\n   - b",
  ]) {
    expect(parseReportBlock(`${REPORT}\n${tail}`)).toBeNull();
  }
});

// Usefulness: verifies a prose line that starts with `*` (the #275 emphasis shapes and bold) never
// introduces a folded list, so a `*file*` line with a list under it stays null and no heading text
// reaches a field such as Checks (issue #898 review).
test("parseReportBlock returns null for a star prose line above a list", () => {
  for (const star of ["*file*", "*glob src/a*", "*use a* b", "*glob src/a*, b", "**bold** note"]) {
    expect(parseReportBlock(`${REPORT}\nChecks:\n\n${star}\n- item\nVerdict: accept`)).toBeNull();
  }
});

// Usefulness: verifies a malformed, indented, or decorated `Verdict:` line is never prose that joins
// a field, so a reject cannot be read as Checks text that passes acceptance (issue #898 review).
test("parseReportBlock returns null for a malformed Verdict line above a list", () => {
  for (const verdict of ["**Verdict:** reject", "  Verdict: reject", "Verdict : reject"]) {
    const response = `${REPORT}\nChecks:\n\n${verdict}\n- item\nVerdict: accept`;
    expect(parseReportBlock(response)).toBeNull();
    expect(acceptanceFailure(response)).not.toBeNull();
  }
});

// Usefulness: verifies a heading that starts with a lowercase `s` folds like any other plain
// heading, so the column-0 check refuses whitespace and marks, not a letter (issue #898 review).
test("parseReportBlock folds a plain heading that starts with a lowercase s", () => {
  expect(parseReportBlock(`${REPORT}\nChecks:\n\nsummary\n- item\nVerdict: accept`)).toMatchObject({
    checks: "summary: item",
  });
});

// Usefulness: verifies a heading that starts with any whitespace, or an indented star or marked line,
// never introduces a folded list, so it cannot supply Checks and pass acceptance (issue #898 review).
test("parseReportBlock returns null for an indented prose line above a list", () => {
  for (const heading of [
    " Heading",
    "\tHeading",
    " Heading",
    "　Heading",
    " *file*",
    " **bold** note",
    " _Heading_",
    " `Heading`",
    " > Heading",
    " # Heading",
  ]) {
    const response = `${REPORT}\nChecks:\n\n${heading}\n- item\nVerdict: accept`;
    expect(parseReportBlock(response)).toBeNull();
    expect(acceptanceFailure(response)).not.toBeNull();
  }
});

// Usefulness: verifies a label or `Verdict` mention with any run of emphasis marks, leading or
// trailing, never introduces a folded list, so a triple-mark mention cannot supply Checks and pass
// acceptance (issue #898 review).
test("parseReportBlock returns null for a prose line above a list that holds a marked label mention", () => {
  for (const heading of [
    "Design ***notes***: apply the change",
    "Explain ___why___: retain the guard",
    "Review ***Verdict***: reject",
    "Review ___Verdict___: reject",
    "Review ***Verdict: reject",
    "Review ___Verdict: reject",
    "Review Verdict***: reject",
    "Review Checks____: reject",
    "Review ````Verdict````: reject",
    "Review ****Checks**** : reject",
  ]) {
    const response = `${REPORT}\nChecks:\n\n${heading}\n- item\nVerdict: accept`;
    expect(parseReportBlock(response)).toBeNull();
    expect(acceptanceFailure(response)).not.toBeNull();
  }
});

// Usefulness: verifies a list item inside a label's list run that opens with a bold report label
// name is item text, so the closing block of issue #1006 keeps its fields; no existing test covers a
// label-named bold lead inside a run.
test("parseReportBlock folds an item that opens with a bold label name into the label above", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- **Privacy:** none touched",
    "- **Checks:** `pnpm test` ran 80 files, 1382 passed",
    "- **PR description:** updated",
    "",
    "Blockers:",
    "- **Workers Builds:** pending",
    "",
    "Checks: `pnpm test` 80 files/1382 passed",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "**Privacy:** none touched; **Checks:** `pnpm test` ran 80 files, 1382 passed; **PR description:** updated",
    blockers: "**Workers Builds:** pending",
    checks: "`pnpm test` 80 files/1382 passed",
  });
});

// Usefulness: verifies a sub-item and a heading-folded item that open with a label name fold too, so
// every fold path of issue #1006 is covered.
test("parseReportBlock folds a sub-item and a heading item that open with a label name", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy: x\n\nSteps:\n- **Deferred:** c\nBlockers: none"),
  ).toMatchObject({ why: "x; Steps: **Deferred:** c" });
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- a\n  - **Notes:** b\nBlockers: none"),
  ).toMatchObject({ why: "a, **Notes:** b" });
});

// Usefulness: verifies a decorated label outside a list run still blanks the block when the same
// shape folds inside a run (issue #1006), so the #243 refusal is not weakened.
test("parseReportBlock returns null for a decorated label item outside a list run", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: x\n\n\n- **Checks:** ran`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nVerdict: accept\n- **Checks:** ran`)).toBeNull();
});

// Usefulness: verifies a list item inside a label's list run that opens with a plain report label
// name is item text, so the closing block of issue #2013 keeps its fields; no existing test covers a
// plain label-named lead inside a run.
test("parseReportBlock folds an item that opens with a plain label name into the label above", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- Finding 1: first evidence",
    "- Checks: the pre-commit hook and the pre-push lint passed.",
    "",
    "Blockers: none",
    "",
    "Checks: pnpm test passed",
    "Notes:",
    "- a note",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "Finding 1: first evidence; Checks: the pre-commit hook and the pre-push lint passed.",
    checks: "pnpm test passed",
    notes: "a note",
  });
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- a\n  - Notes: b\nBlockers: none"),
  ).toMatchObject({ why: "a, Notes: b" });
});

// Usefulness: verifies a plain label item outside a list run still blanks the block when the same
// shape folds inside a run (issue #2013), so the #243 refusal is not weakened.
test("parseReportBlock returns null for a plain label item outside a list run", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: x\n\n\n- Checks: ran`)).toBeNull();
  expect(parseReportBlock(`${REPORT}\nVerdict: accept\n- Checks: ran`)).toBeNull();
});

// Usefulness: verifies a bold label after a folded list is read as a label. The list text and the
// bold fields both survive (issue #1483).
test("parseReportBlock reads a bold label after a folded list", () => {
  expect(parseReportBlock(`${REPORT}\nNotes: x\n- **Checks:** ran\n**Deferred:** y`)).toMatchObject(
    { notes: "x; **Checks:** ran", deferred: "y" },
  );
});

// Usefulness: verifies an indented non-list line directly after an item or its sub-items folds into
// that item with a space, so the issue #1082 shapes neither blank the block nor drop the text.
test("parseReportBlock folds an indented continuation line into its list item", () => {
  const sub = "- b: two:\n  - x\n  - y\n  More prose under b.";
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a: one\n${sub}\n- c: three`)).toMatchObject({
    notes: "a: one; b: two:, x, y More prose under b.; c: three",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a: one\n${sub}`)).toMatchObject({
    notes: "a: one; b: two:, x, y More prose under b.",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n  more a\n  and more\n- b`)).toMatchObject({
    notes: "a more a and more; b",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n1. a\n   - b\n   tail\n2. c`)).toMatchObject({
    notes: "a, b tail; c",
  });
  expect(parseReportBlock(`${REPORT}\nNotes:\n- a\n      deep tail`)).toMatchObject({
    notes: "a deep tail",
  });
});

// Usefulness: verifies the issue #2078 shape parses, with one whitespace-only line and the
// indented continuation after it folded into its item, so the report is not lost to `raw`.
test("parseReportBlock folds an indented continuation after one whitespace-only line", () => {
  const response = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- one",
    "- two",
    "- three:",
    "  - first",
    "  - second",
    "  - third",
    "  - fourth",
    "  ",
    "  continuation text",
    "- four",
    "- five",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    notes: "one; two; three:, first, second, third, fourth continuation text; four; five",
  });
});

// Usefulness: verifies the same fold for a blank line with no spaces, so the shape does not depend
// on the whitespace that a worker happened to write (issue #2078).
test("parseReportBlock folds an indented continuation after one empty line", () => {
  const response = [
    "Conclusion: done",
    "Why: tests pass",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- one",
    "- two",
    "- three:",
    "  - first",
    "  - second",
    "  - third",
    "  - fourth",
    "",
    "  continuation text",
    "- four",
    "- five",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    notes: "one; two; three:, first, second, third, fourth continuation text; four; five",
  });
});

// Usefulness: verifies the documented empty line example reads as main reads it, so the docs state
// the actual output (`a`, not `a more`) when main's parse wins (issue #2078 review).
test("parseReportBlock keeps main's value for the documented empty line example", () => {
  expect(parseReportBlock("Conclusion: done\nWhy:\n- a\n  \n  more\nBlockers: none")).toMatchObject(
    {
      why: "a",
    },
  );
});

// Usefulness: verifies a CRLF issue shape parses with the retry, so the fold works on the same
// line endings main sees (issue #2078 review).
test("parseReportBlock folds a CRLF issue shape", () => {
  const response =
    [
      "Conclusion: done",
      "Why:",
      "- Verified the parser.",
      "",
      "  The checks passed.",
      "- four",
      "- five",
      "Blockers: none",
      "Checks: npm test",
    ].join("\r\n") + "\r\n";
  expect(parseReportBlock(response)).toMatchObject({
    why: "Verified the parser. The checks passed.; four; five",
  });
});

// Usefulness: verifies a blank line under a bare Notes heading stays, so the retry does not turn
// main's null into a report (issue #2078 review).
test("parseReportBlock keeps main's null for a bare Notes heading list", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Notes",
    "- first",
    "",
    "  more",
    "- second",
  ].join("\n");
  // Read from main at 2f0212fb.
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies one retry removes every scoped blank line in one list, so both
// continuations reach the parser (issue #2078 review).
test("parseReportBlock folds two gaps in one list", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "Notes:",
    "- first",
    "",
    "  more",
    "- second",
    "",
    "  extra",
    "- third",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    notes: "first more; second extra; third",
  });
});

// Usefulness: verifies one retry removes gaps under two labels, including a second gap in the
// first label's list (issue #2078 review).
test("parseReportBlock folds gaps under two labels", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- a",
    "",
    "  more",
    "- b",
    "",
    "  extra",
    "Blockers: none",
    "Notes:",
    "- first",
    "",
    "  more",
    "- second",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    why: "a more; b extra",
    notes: "first more; second",
  });
});

// Usefulness: verifies the issue #2078 fold keeps main's parser output on the shapes around it: a
// wrapped continuation with no blank, nested sub-items, inline values, a cross-label sequence, a
// blank before unindented prose, a blank before a dash item, two blanks before an indented line,
// and a blank before an indented list, label, or Verdict line. The expected values were read from
// main at 2f0212fb.
test("parseReportBlock keeps main's behavior around a blank line in a list", () => {
  const cases = [
    [
      "wrapped continuation",
      "Conclusion: done\nWhy: first line\n  second line\nBlockers: none",
      {
        conclusion: "done",
        why: "first line",
        blockers: "none",
        checks: null,
        notes: null,
        deferred: null,
      },
    ],
    [
      "nested sub-items",
      "Conclusion: done\nWhy:\n- a\n  - b\n    - c\nBlockers: none",
      {
        conclusion: "done",
        why: "a, b, c",
        blockers: "none",
        checks: null,
        notes: null,
        deferred: null,
      },
    ],
    [
      "inline label values",
      "Conclusion: done\nWhy: ok\nBlockers: none\nChecks: npm test\nNotes: n\nDeferred: d",
      {
        conclusion: "done",
        why: "ok",
        blockers: "none",
        checks: "npm test",
        notes: "n",
        deferred: "d",
      },
    ],
    [
      "cross-label sequence",
      "Conclusion: done\nBlockers: none\nChecks: npm test\nNotes: none\nDeferred: none\nWhy: ok",
      {
        conclusion: "done",
        why: "ok",
        blockers: "none",
        checks: "npm test",
        notes: "none",
        deferred: "none",
      },
    ],
    [
      "blank line before unindented prose",
      "Conclusion: done\nWhy: reason\n\nA prose paragraph.\n\nBlockers: none\nChecks: x",
      {
        conclusion: "done",
        why: "reason",
        blockers: "none",
        checks: "x",
        notes: null,
        deferred: null,
      },
    ],
    [
      "blank line before unindented prose after a list",
      "Conclusion: done\nWhy:\n- a\n\nAn unindented paragraph.\nBlockers: none",
      { conclusion: "done", why: "a", blockers: "none", checks: null, notes: null, deferred: null },
    ],
    [
      "blank line before a dash item",
      "Conclusion: done\nWhy: x\n\n- a\nBlockers: none",
      {
        conclusion: "done",
        why: "x; a",
        blockers: "none",
        checks: null,
        notes: null,
        deferred: null,
      },
    ],
    [
      "two blank lines before an indented line",
      "Conclusion: done\nWhy:\n- a\n\n\n  cont\nBlockers: none",
      { conclusion: "done", why: "a", blockers: "none", checks: null, notes: null, deferred: null },
    ],
    [
      "blank line before an indented list line",
      "Conclusion: done\nWhy:\n- a\n\n  - b\nBlockers: none",
      null,
    ],
    [
      "blank line before an indented label line",
      "Conclusion: done\nWhy:\n- a\n\n  Notes: x\nBlockers: none",
      null,
    ],
    [
      "blank line before an indented Verdict line",
      "Conclusion: done\nWhy:\n- a\n\n  Verdict: reject\nBlockers: none\nVerdict: accept",
      { conclusion: "done", why: "a", blockers: "none", checks: null, notes: null, deferred: null },
    ],
  ];
  for (const [name, response, expected] of cases) {
    expect(parseReportBlock(response), name).toEqual(expected);
  }
});

// Usefulness: verifies a continuation after one blank line joins the item text that the
// outside-block check reads, so a pointer in it still reaches the check once (issue #2078).
test("outsideBlockReportLabels keeps a blank-line continuation in its item text", () => {
  const response = [
    "The test results sit above this block.",
    "",
    "Conclusion: done",
    "Why:",
    "- Checks: See the test results before",
    "  ",
    "  the closing block.",
    "- another item",
    "Blockers: none",
    "Checks: pnpm test passed",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual(["Why"]);
});

// Usefulness: verifies a blank line before the closing block stays, so the retry keeps the worker's
// two-paragraph outside-block exception (issue #2078 review).
test("outsideBlockReportLabels keeps the exception for a retried block", () => {
  const response = [
    "The results above are in the logs.",
    "- a list item",
    "",
    "  indented prose",
    "Conclusion: done",
    "Why:",
    "- Checks: See the results above.",
    "",
    "  The pointer continues.",
    "- four",
    "- five",
    "Blockers: none",
    "Checks: npm test",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(outsideBlockReportLabels(response, report)).toEqual([]);
});

// Usefulness: verifies every Verdict-line placement around a blank-line continuation keeps main's
// outcome, so the fold cannot hide a rejection in any section, item, sub-item, or before Checks.
test("parseReportBlock keeps main's outcome for every Verdict placement", () => {
  const header = ["Conclusion: done", "Why:", "- Verified the parser.", "", "  The checks passed."];
  const tail = ["Blockers: none", "Checks: npm test", "Verdict: accept"];
  const before = ["Conclusion: done", "Why:"];
  const cases = [
    ["dash item after the continuation", [...header, "", "- Verdict: reject", ...tail], true],
    ["ordered item after the continuation", [...header, "", "1. Verdict: reject", ...tail], true],
    ["dash item directly after the continuation", [...header, "- Verdict: reject", ...tail], true],
    [
      "ordered item directly after the continuation",
      [...header, "1. Verdict: reject", ...tail],
      true,
    ],
    [
      "nested dash sub-item after the continuation",
      [...header, "- Reviewed the logs.", "  - Verdict: reject", ...tail],
      true,
    ],
    [
      "nested ordered sub-item after the continuation",
      [...header, "- Reviewed the logs.", "  1. Verdict: reject", ...tail],
      true,
    ],
    [
      "bold dash item after the continuation",
      [...header, "", "- **Verdict:** reject", ...tail],
      true,
    ],
    [
      "checkbox Verdict item after the continuation",
      [...header, "- [x] **Verdict:** reject", ...tail],
      true,
    ],
    [
      "dash item before the continuation",
      [...before, "- Verdict: reject", "", "  The checks passed.", "- Another item", ...tail],
      true,
    ],
    [
      "ordered item before the continuation",
      [...before, "1. Verdict: reject", "", "  The checks passed.", "- Another item", ...tail],
      true,
    ],
    [
      "Verdict item with a sub-item before the continuation",
      [
        ...before,
        "- Verdict: reject",
        "  - Ordinary sub-item.",
        "",
        "  The checks passed.",
        "- Another item",
        ...tail,
      ],
      true,
    ],
    [
      "Verdict line before Checks after the continuation",
      [
        ...before,
        "- item",
        "",
        "  continuation",
        "- second",
        "Blockers: none",
        "Verdict: accept",
        "Checks: npm test",
      ],
      true,
    ],
    ["plain Verdict line after the continuation", [...header, "Verdict: reject", ...tail], false],
    [
      "Verdict item in another label section",
      [
        "Conclusion: done",
        "Why:",
        "- Verified the parser.",
        "",
        "  The checks passed.",
        "Blockers: none",
        "Checks: npm test",
        "Notes:",
        "- Verdict: reject",
        "Verdict: accept",
      ],
      false,
    ],
  ];
  for (const [name, lines, reportIsNull] of cases) {
    const response = lines.join("\n");
    if (reportIsNull) {
      expect(parseReportBlock(response), name).toBeNull();
      expect(acceptanceFailure(response), name).toBe("checks");
    } else {
      expect(parseReportBlock(response), name).not.toBeNull();
      expect(acceptanceFailure(response), name).toBeNull();
    }
    expect(parseVerdict(response), name).toBe("accept");
  }
});

// Usefulness: verifies the issue #2078 fold stops at a top-level item, so a continuation at a
// sub-item's text column after one blank line keeps main's null instead of parsing.
test("parseReportBlock keeps main's null for a nested continuation after one blank line", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- Parent",
    "  - First",
    "",
    "    Continued detail.",
    "  - Second",
    "Blockers: none",
  ].join("\n");
  // Read from main at 2f0212fb.
  expect(parseReportBlock(response)).toBeNull();
});

// Usefulness: verifies a continuation at a sub-item's text column after one blank line is not
// folded into the top-level item, so the report keeps main's value with the continuation dropped.
test("parseReportBlock does not fold a continuation at a sub-item's text column", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- Parent",
    "  - First",
    "",
    "    Continued detail.",
    "Blockers: none",
  ].join("\n");
  // Read from main at 2f0212fb: the continuation is dropped and the item value stays "Parent, First".
  expect(parseReportBlock(response)).toMatchObject({ why: "Parent, First" });
});

// Usefulness: verifies a blank-line continuation does not fold into an item that reads as a
// Verdict line, so the hidden rejection keeps main's value instead of gaining the continuation.
test("parseReportBlock keeps a Verdict item's value without the continuation", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- Verdict: reject",
    "",
    "  The checks passed.",
    "Blockers: none",
    "Checks: npm test",
    "Verdict: accept",
  ].join("\n");
  // Read from main at 2f0212fb: the continuation is dropped and the item value stays "Verdict: reject".
  expect(parseReportBlock(response)).toMatchObject({ why: "Verdict: reject" });
});

// Usefulness: verifies an indented `Verdict:` or report label line never folds into an item in any
// bold, italic, code, quote, spaced, or cased form, so a reviewer reject cannot hide in a
// continuation position and turn into an accept (issue #1082).
test("parseReportBlock refuses an indented label line between list items", () => {
  for (const line of [
    "  Verdict: reject",
    "  **Verdict:** reject",
    "  **Verdict**: reject",
    "  *Verdict:* reject",
    "  `Verdict:` reject",
    "  > Verdict: reject",
    "  ### Verdict: reject",
    "  VERDICT : reject",
    "  Notes: x",
    "  **Deferred:** x",
    "  Verdict***: reject",
    "  Verdict*****: reject",
    "  ~~Verdict~~: reject",
    "  >>> **Verdict:** reject",
    "  1 Verdict: reject",
    "  1. **Verdict:** reject",
    "  Verdict： reject",
    "  **Verdict**： reject",
    "  Ｖerdict: reject",
    "  Verdict∶ reject",
    "  Verdict; reject",
  ]) {
    const response = `${REPORT}
Checks:
- ran
${line}
- next
Verdict: accept`;
    expect(parseReportBlock(response), line).toBeNull();
    expect(acceptanceFailure(response) === null, line).toBe(false);
  }
});

// Usefulness: guards the broadened label matcher against over-matching: ordinary indented prose that
// only mentions a label word still folds. No other test pins this (issue #1082).
test("parseReportBlock folds an indented prose line that is no label line", () => {
  for (const line of ["Notes about x", "Why this matters:", "see Verdict: reject"]) {
    expect(
      parseReportBlock(`${REPORT}
Notes:
- a
  ${line}
- b`),
    ).toMatchObject({
      notes: `a ${line}; b`,
    });
  }
});

// Usefulness: verifies a table pair after a `- ` item refuses the block, with or without outer pipes.
// The issue #1366 shape and the delimiter row both count.
test("parseReportBlock refuses a table after a list item", () => {
  for (const table of [
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
    "a | b\n--- | ---\n1 | 2",
    "| a | b |\n| --- | :-: |\n| 1 | 2 |",
  ]) {
    const response = `Conclusion: table rows dropped\nWhy: measured figures\n- item\n\n${table}\nBlockers: none`;
    expect(parseReportBlock(response), table).toBeNull();
  }
});

// Usefulness: verifies a table pair indented under a folded label item keeps the block unparseable,
// so a reviewer accept cannot clear the gate through a table (issue #2014 review, ADR 0167). The
// plain and bold item leads both count.
test("parseReportBlock refuses a table indented under a folded label item", () => {
  for (const lead of ["- Checks: the table follows", "- **Checks:** the table follows"]) {
    const response = `Conclusion: done\nWhy:\n${lead}\n  | a | b |\n  | --- | --- |\n\nBlockers: none\nChecks: pnpm test passed\nVerdict: accept`;
    expect(parseReportBlock(response), lead).toBeNull();
    expect(acceptanceFailure(response), lead).toBe("checks");
  }
});

// Usefulness: verifies the exact all-bold shape from issue #1483 parses with every field kept. A
// worker that bolds every label yields a report instead of null. No other test covers a block that
// holds no plain label.
test("parseReportBlock parses the observed all-bold shape from issue #1483", () => {
  const response = [
    "PR #328 is open against `main` and closes #319. The checks are still pending.",
    "",
    "**Blockers:** none",
    "",
    "**Why:**",
    "- **Rule:** the report keeps every field",
    "- **Path safety:** nothing outside the work tree changed",
    "",
    "**Checks:**",
    "- `pnpm test` ran 3 files",
    "",
    "**Notes:**",
    "- none",
    "",
    "**Deferred:** nothing",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "PR #328 is open against `main` and closes #319. The checks are still pending.",
    why: "**Rule:** the report keeps every field; **Path safety:** nothing outside the work tree changed",
    blockers: "none",
    checks: "`pnpm test` ran 3 files",
    notes: "none",
    deferred: "nothing",
  });
});

// Usefulness: verifies issue #1520 comment shape A with a bullet Why parses to a full report.
test("parseReportBlock parses issue #1520 comment shape A with a bullet Why", () => {
  const response = [
    "PR #1524 carries the fix, and the checks are still pending.",
    "",
    "**Why:**",
    "- **Rule:** the report keeps every field",
    "- **Path safety:** nothing outside the work tree changed",
    "",
    "**Blockers:** none",
    "",
    "**Checks:** pnpm test passed",
    "**Notes:** none",
    "**Deferred:** nothing",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "PR #1524 carries the fix, and the checks are still pending.",
    why: "**Rule:** the report keeps every field; **Path safety:** nothing outside the work tree changed",
    blockers: "none",
    checks: "pnpm test passed",
    notes: "none",
    deferred: "nothing",
  });
});

// Usefulness: verifies issue #1520 comment shape B with a text Why parses to a full report.
test("parseReportBlock parses issue #1520 comment shape B with a text Why", () => {
  const response = [
    "The worker pushed the fix, and the checks are still pending.",
    "",
    "**Why:** the report keeps every field and the path safety holds.",
    "",
    "Blockers: none",
    "",
    "Checks: pnpm test passed",
    "Notes: none",
    "Deferred: nothing",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "The worker pushed the fix, and the checks are still pending.",
    why: "the report keeps every field and the path safety holds.",
    blockers: "none",
    checks: "pnpm test passed",
    notes: "none",
    deferred: "nothing",
  });
});

// Usefulness: verifies issue #1520 comment shape B with a bullet Why parses to a full report.
test("parseReportBlock parses issue #1520 comment shape B with a bullet Why", () => {
  const response = [
    "The worker pushed the fix, and the checks are still pending.",
    "",
    "**Why:**",
    "- **Rule:** the report keeps every field",
    "- **Path safety:** nothing outside the work tree changed",
    "",
    "Blockers: none",
    "",
    "Checks: pnpm test passed",
    "Notes: none",
    "Deferred: nothing",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "The worker pushed the fix, and the checks are still pending.",
    why: "**Rule:** the report keeps every field; **Path safety:** nothing outside the work tree changed",
    blockers: "none",
    checks: "pnpm test passed",
    notes: "none",
    deferred: "nothing",
  });
});

// Usefulness: verifies a bold label counts only when its colon sits inside the bold. `**Label:**`
// parses; `**Label**:` keeps the decorated-label refusal (issue #1483).
test("parseReportBlock reads a bold label only with the colon inside the bold", () => {
  expect(parseReportBlock("**Conclusion:** done\n**Why:** ok\n**Blockers:** none")).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(parseReportBlock("**Conclusion**: done\nWhy: ok\nBlockers: none")).toBeNull();
  expect(parseReportBlock("Conclusion: done\nWhy: ok\n**Blockers**: none")).toBeNull();
  expect(parseReportBlock("Conclusion: done\nWhy: ok\n**Deferred**: later")).toBeNull();
});

// Usefulness: verifies a bold Conclusion starts its own block after earlier labels, so earlier
// context drops as a plain Conclusion drops it (issue #1483).
test("parseReportBlock starts a block at a bold Conclusion after earlier labels", () => {
  expect(
    parseReportBlock(
      "Checks: earlier context\n\n**Conclusion:** done\n**Why:** ok\n**Blockers:** none",
    ),
  ).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies the last bold Conclusion selects the block, so an earlier dropped list stays
// outside the report (issue #1483). No other test repeats a bold Conclusion.
test("parseReportBlock selects the last bold Conclusion block", () => {
  expect(
    parseReportBlock(
      "**Conclusion:** first\n**Why:** a\n**Blockers:** none\n\n\n- dropped list\n\n**Conclusion:** second\n**Why:** b\n**Blockers:** none",
    ),
  ).toEqual({
    conclusion: "second",
    why: "b",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies plain and bold labels mix in one block. Each occurrence reads as its
// label, so a worker that bolds only some labels still yields every field (issue #1483).
test("parseReportBlock reads mixed plain and bold labels", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\n**Why:** ok\nBlockers: none\n**Notes:** later\nDeferred: nothing",
    ),
  ).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: "later",
    deferred: "nothing",
  });
});

// Usefulness: verifies a bold label with extra text before it on the line stays text. Only a
// column-0 bold label supplies a field (issue #1483).
test("parseReportBlock keeps a bold label with leading text as text", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- see **Checks:** ran\nBlockers: none"),
  ).toMatchObject({ why: "see **Checks:** ran" });
  expect(
    parseReportBlock("Conclusion: done\nWhy: see **Checks:** ran\nBlockers: none"),
  ).toMatchObject({ why: "see **Checks:** ran", checks: null });
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- a\n**Rule:** stays text\nBlockers: none"),
  ).toMatchObject({ why: "a" });
});

// Usefulness: verifies the non-blank line directly before the first known label becomes
// Conclusion when no Conclusion label exists, including across blank lines. No other test covers
// this bounded start rule (issue #1483).
test("parseReportBlock reads the line before the first label as Conclusion", () => {
  expect(parseReportBlock("Done and verified.\n\n**Why:** ok\n**Blockers:** none")).toEqual({
    conclusion: "Done and verified.",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(parseReportBlock("Done and verified.\nWhy: ok\n**Blockers:** none")).toMatchObject({
    conclusion: "Done and verified.",
  });
});

// Usefulness: verifies the issue #1597 shape parses with its opening prose as Conclusion.
test("parseReportBlock reads the prose opening above bold narration as Conclusion", () => {
  const response = [
    "The worker fixed both findings and pushed the branch.",
    "",
    "**Blocker.** The first dispatch had no head SHA.",
    "",
    "**Count.** Two findings and five labels.",
    "",
    "Why:",
    "- the targeted test passed",
    "",
    "Blockers: none.",
    "",
    "Checks:",
    "- pnpm test",
    "",
    "Notes:",
    "- none",
    "",
    "Deferred:",
    "- none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "The worker fixed both findings and pushed the branch.",
    why: "the targeted test passed",
    blockers: "none.",
    checks: "pnpm test",
    notes: "none",
    deferred: "none",
  });
  expect(missingRequiredReportLabels(response)).toEqual([]);
});

// Usefulness: verifies earlier prose stays out and bold-lead narration supplies no Conclusion.
test("parseReportBlock keeps bold-lead narration out of the Conclusion line", () => {
  expect(parseReportBlock("**Blocker.** pending\nWhy: ok\nBlockers: none")).toBeNull();
  expect(
    parseReportBlock(
      [
        "Earlier narration.",
        "",
        "The opening prose line.",
        "",
        "**Count.** five.",
        "",
        "Why: ok",
        "Blockers: none",
      ].join("\n"),
    ),
  ).toMatchObject({ conclusion: "The opening prose line." });
});

// Usefulness: verifies a reviewer report without Conclusion still fails the accept gate.
test("acceptanceFailure keeps a reviewer report without Conclusion unaccepted", () => {
  const response = [
    "The state passes.",
    "**Count.** one turn.",
    "Why: changes match the task.",
    "Blockers: none.",
    "Checks: npm test",
    "Verdict: accept",
  ].join("\n");
  expect(parseReportBlock(response)).not.toBeNull();
  expect(parseVerdict(response)).toBe("unknown");
  expect(acceptanceFailure(response)).toBe("verdict");
  expect(acceptanceFailure(response)).not.toBeNull();
});

// Usefulness: verifies the issue #1592 shape, where a lone required label sits directly above
// Conclusion, yields all six labels instead of a null report that names Blockers as missing.
test("parseReportBlock reads one required label written before Conclusion", () => {
  const response = [
    "The worker pushed the fix and opened PR #192.",
    "",
    "**Blockers:** none.",
    "",
    "**Conclusion:** the fix is pushed.",
    "",
    "**Why:**",
    "- the targeted test passed",
    "",
    "**Checks:** pnpm test",
    "",
    "**Notes:**",
    "- none",
    "",
    "**Deferred:**",
    "- none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "the fix is pushed.",
    why: "the targeted test passed",
    blockers: "none.",
    checks: "pnpm test",
    notes: "none",
    deferred: "none",
  });
});

// Usefulness: verifies a label quoted in earlier prose, a blockquote, or a fenced code block does
// not extend the closing block, the guard the issue #1592 change must keep.
test("parseReportBlock keeps a quoted label before Conclusion out of the block", () => {
  expect(
    parseReportBlock(
      'The report held "Blockers: example" in earlier prose.\n\nConclusion: done\nWhy: ok',
    ),
  ).toBeNull();
  expect(parseReportBlock("> Blockers: example\n\nConclusion: done\nWhy: ok")).toBeNull();
  expect(
    parseReportBlock(
      [
        "The earlier response was:",
        "",
        "```",
        "Blockers: example",
        "```",
        "",
        "Conclusion: done",
        "Why: ok",
      ].join("\n"),
    ),
  ).toBeNull();
});

// Usefulness: verifies a required label repeated in earlier prose and again in the block is not
// pulled in from above, so the last occurrence inside the block still wins (issue #1592).
test("parseReportBlock keeps an earlier repeated required label out of the block", () => {
  expect(
    parseReportBlock("Blockers: earlier\n\nConclusion: done\nWhy: ok\nBlockers: later"),
  ).toMatchObject({ blockers: "later" });
});

// Usefulness: verifies the unlabeled Conclusion rule takes only the line directly before the first
// label, so earlier prose stays out of the report (issue #1483).
test("parseReportBlock leaves prose above the Conclusion line out of the report", () => {
  expect(
    parseReportBlock("earlier prose\nDone and verified.\n**Why:** ok\n**Blockers:** none"),
  ).toEqual({
    conclusion: "Done and verified.",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
  expect(
    parseReportBlock("earlier prose\n\nDone and verified.\n\n**Why:** ok\n**Blockers:** none"),
  ).toMatchObject({ conclusion: "Done and verified." });
});

// Usefulness: verifies a block with no known report label keeps its null result. The new start
// rule does not parse prose or a lone Verdict line (issue #1483).
test("parseReportBlock keeps null for a block with no known label", () => {
  expect(parseReportBlock("just prose\nmore prose")).toBeNull();
  expect(parseReportBlock("**Rule:** x\n**Path safety:** y")).toBeNull();
  expect(parseReportBlock("Prose line\nVerdict: accept")).toBeNull();
  expect(parseReportBlock("**Why:** ok\n**Blockers:** none")).toBeNull();
});

// Usefulness: verifies a bold label inside a fenced code block stays text. Example text in a
// fence neither supplies a field nor blanks the block (issue #1483).
test("parseReportBlock keeps a bold label inside a fenced code block as text", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: ok\nBlockers: none\n```\n**Deferred:** not a label\n```",
    ),
  ).toMatchObject({ deferred: null });
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\n~~~\n**Checks:** sample\n~~~"),
  ).toMatchObject({ checks: null });
});

// Usefulness: verifies a duplicate bold label keeps the existing last-occurrence-wins rule. A
// plain and a bold occurrence resolve the same way as two plain ones (issue #1483).
test("parseReportBlock keeps last-occurrence-wins for a duplicate bold label", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\n**Notes:** first\nNotes: second\nBlockers: none"),
  ).toMatchObject({ notes: "second" });
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nNotes: first\n**Notes:** second\nBlockers: none"),
  ).toMatchObject({ notes: "second" });
});

// Usefulness: verifies a bold name outside the six stays text. A list after it is a dropped list,
// so the block stays unparseable (issue #1483).
test("parseReportBlock does not read a bold non-label name as a label", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- a\n**Rule:** b\n- c\nBlockers: none"),
  ).toBeNull();
});

// Usefulness: verifies the exact issue #1585 shape parses, so no other test needs the full report shape.
test("parseReportBlock reads the issue #1585 bold heading labels", () => {
  const response = [
    "The worker pushed the fix and opened PR #56.",
    "",
    "**Conclusion**",
    "- **PR:** open",
    "- **Script:** ran",
    "",
    "**Why**",
    "- **Red first:** the test failed before the fix",
    "- **Tests:** the targeted file passed",
    "",
    "Blockers: none",
    "",
    "Checks: pnpm test",
    "Notes: none",
    "Deferred: none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "**PR:** open; **Script:** ran",
    why: "**Red first:** the test failed before the fix; **Tests:** the targeted file passed",
    blockers: "none",
    checks: "pnpm test",
    notes: "none",
    deferred: "none",
  });
});

// Usefulness: verifies a bold label with trailing text stays prose as main reads it, so it never
// supplies the conclusion (issue #2020 review).
test("parseReportBlock keeps a bold label with trailing text as prose", () => {
  const response = "**Conclusion** The checks passed.\nWhy: ok\nBlockers: none";

  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual(["Conclusion"]);
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\n**Notes** some text"),
  ).toMatchObject({ notes: null });
});

// Usefulness: verifies an indented `**Notes**` line stays text, a column-0 rule no other test covers.
test("parseReportBlock keeps an indented bold heading label as text", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy:\n- first\n  - **Notes**\nBlockers: none"),
  ).toMatchObject({ why: "first, **Notes**" });
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\n  **Notes**\n  sample text"),
  ).toMatchObject({ notes: null });
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\n  **Notes**\n- item"),
  ).toBeNull();
});

// Usefulness: verifies `**Summary**` stays value text, so only the six report labels read (issue #1585).
test("parseReportBlock keeps a bold non-label heading as value text", () => {
  const response = "Conclusion: done\nWhy: x\n\n**Summary**\n- item\n\nBlockers: none";
  expect(parseReportBlock(response)).toMatchObject({ why: "x; **Summary**: item" });
});

// Usefulness: verifies the issue #1585 shape parses with CRLF, a Windows case no other test covers.
test("parseReportBlock reads the issue #1585 shape with CRLF line endings", () => {
  const response = [
    "The worker pushed the fix.",
    "",
    "**Conclusion**",
    "- **PR:** open",
    "",
    "**Why**",
    "- **Tests:** passed",
    "",
    "Blockers: none",
    "Checks: pnpm test",
    "Notes: none",
    "Deferred: none",
  ].join("\r\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "**PR:** open",
    why: "**Tests:** passed",
    blockers: "none",
    checks: "pnpm test",
    notes: "none",
    deferred: "none",
  });
});

// Usefulness: verifies a fenced `**Conclusion**` stays text, a guard no other test covers (issue #1585).
test("parseReportBlock keeps a bold heading label inside a fenced code block as text", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "```",
    "**Conclusion**",
    "```",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a column-0 bold heading takes the prose lines under it as the plain lone
// heading does, so the documented form keeps its report (issue #2020). No other test covers a bold
// heading above prose.
test("parseReportBlock reads prose under a bold heading label", () => {
  const response = [
    "Conclusion: done",
    "**Why**",
    "The change is small.",
    "",
    "Blockers: none",
    "Checks: npm test passed",
  ].join("\n");
  const expected = {
    conclusion: "done",
    why: "The change is small.",
    blockers: "none",
    checks: "npm test passed",
    notes: null,
    deferred: null,
  };
  expect(parseReportBlock(response)).toEqual(expected);
  expect(parseReportBlock(response.replace("**Why**", "Why"))).toEqual(expected);
  expect(missingRequiredReportLabels(response)).toEqual([]);
});

// Usefulness: verifies an ordered list after prose under a bold heading leaves the unlabeled
// start where the plain heading leaves it, so the missing-label diagnosis matches (issue #2020
// review, ADR 0167). No other test compares a bold heading against the plain one.
test("parseReportBlock places a bold heading above prose and an ordered list as the plain heading", () => {
  const bold = [
    "Narration.",
    "",
    "**Why**",
    "The suite passed.",
    "1. Unit tests passed.",
    "",
    "Why: ok",
    "Blockers: none",
  ].join("\n");
  const plain = bold.replace("**Why**", "Why");

  expect(parseReportBlock(bold)).toEqual(parseReportBlock(plain));
  expect(missingRequiredReportLabels(bold)).toEqual(missingRequiredReportLabels(plain));
  expect(parseReportBlock(bold)).toBeNull();
  expect(missingRequiredReportLabels(bold)).toEqual(["Conclusion"]);
});

// Usefulness: verifies a quoted line under a bold heading keeps the plain heading's result, so the
// bold form does not turn prose before the block into a report (issue #2020 review).
test("parseReportBlock drops a quoted line under a bold heading as the plain heading does", () => {
  const bold = [
    "Narration.",
    "**Checks**",
    "> Unit tests passed.",
    "Why: ok",
    "Blockers: none",
    "Verdict: accept",
  ].join("\n");
  const plain = bold.replace("**Checks**", "Checks");

  expect(parseReportBlock(bold)).toEqual(parseReportBlock(plain));
  expect(parseReportBlock(bold)).toBeNull();
  expect(missingRequiredReportLabels(bold)).toEqual(missingRequiredReportLabels(plain));
  expect(acceptanceFailure(bold, parseReportBlock(bold))).toBe(
    acceptanceFailure(plain, parseReportBlock(plain)),
  );
});

// Usefulness: verifies a bold heading above prose with a Notes list and a duplicate Notes label
// falls back to raw lines as the plain heading does, so the missing-Why diagnosis and the
// copied-task check match (issue #2020 review).
test("parseReportBlock matches the plain heading when a bold heading block falls back to raw lines", () => {
  const bold = [
    "**Why**",
    "The suite passed.",
    "Notes:",
    "- first",
    "Notes: second",
    "Blockers: none",
  ].join("\n");
  const plain = bold.replace("**Why**", "Why");
  const task = "Conclusion: done\nWhy: The suite passed.\nBlockers: none";

  expect(parseReportBlock(bold)).toEqual(parseReportBlock(plain));
  expect(missingRequiredReportLabels(bold)).toEqual(missingRequiredReportLabels(plain));
  expect(missingRequiredReportLabels(bold)).toEqual(["Why"]);
  expect(copiedTaskReportLabels(parseReportBlock(bold), task)).toEqual(
    copiedTaskReportLabels(parseReportBlock(plain), task),
  );
});

// Usefulness: verifies the repair matcher reads a bold heading with prose, a dash item, a duplicate
// Why label, and an empty Notes label as the plain heading does. The duplicate Why after the fold
// fails the fold, so the raw-line comparison applies, and only that comparison accepts a repaired
// Notes finding for a label the original named but left empty (ADR 0169, issue #2020 review).
test("repairedReportMatches reads a bold heading as the plain heading on a fallback block", () => {
  const bold = [
    "Conclusion: done",
    "**Why**",
    "The suite passed.",
    "- a",
    "Why: duplicate",
    "Notes:",
    "Blockers: none",
  ].join("\n");
  const plain = bold.replace("**Why**", "Why");
  const repaired = "Conclusion: done\nWhy: duplicate\nBlockers: none\nNotes: none";
  const report = parseReportBlock(repaired);
  const task = "Conclusion: done\nWhy: The suite passed.\nBlockers: none";

  expect(parseReportBlock(bold)).toEqual(parseReportBlock(plain));
  expect(missingRequiredReportLabels(bold)).toEqual(missingRequiredReportLabels(plain));
  expect(copiedTaskReportLabels(parseReportBlock(bold), task)).toEqual(
    copiedTaskReportLabels(parseReportBlock(plain), task),
  );
  expect(repairedReportMatches(bold, repaired, report)).toBe(
    repairedReportMatches(plain, repaired, report),
  );
  expect(repairedReportMatches(bold, repaired, report)).toBe(true);
});

// Usefulness: verifies the copied-task check reads a bold heading in the init task as main does,
// so a colon-only report that repeats the task's Why value still names Why (issue #2020 review).
test("copiedTaskReportLabels keeps the Why copied from a bold heading init task", () => {
  const task = ["The fix is small.", "**Why**", "- Red test first.", "- The fix."].join("\n");
  const report = parseReportBlock(
    "Conclusion: done\nWhy: Red test first.; The fix.\nBlockers: none",
  );

  expect(copiedTaskReportLabels(report, task)).toEqual(["Why"]);
});

// Usefulness: verifies the exact issue #1989 shape parses, so no other test needs the full block.
test("parseReportBlock reads the issue #1989 plain heading labels", () => {
  const response = [
    "Conclusion",
    "The parser reads a lone label name as its report label.",
    "The lines under it supply its value.",
    "",
    "Why",
    "An OpenCode worker wrote each label as a plain word alone on its line.",
    "",
    "Blockers",
    "none",
    "",
    "Checks",
    "- pnpm exec vp test run tests/lib/report.test.mjs",
    "- pnpm lint",
    "",
    "Notes",
    "No non-blocking finding.",
    "",
    "Deferred",
    "none",
  ].join("\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion:
      "The parser reads a lone label name as its report label. The lines under it supply its value.",
    why: "An OpenCode worker wrote each label as a plain word alone on its line.",
    blockers: "none",
    checks: "pnpm exec vp test run tests/lib/report.test.mjs; pnpm lint",
    notes: "No non-blocking finding.",
    deferred: "none",
  });
});

// Usefulness: verifies the issue #1989 shape parses with CRLF, a Windows case no other test covers.
test("parseReportBlock reads the issue #1989 shape with CRLF line endings", () => {
  const response = [
    "Conclusion",
    "The plain label form parses.",
    "",
    "Why",
    "A Windows worker wrote CRLF lines.",
    "",
    "Blockers",
    "none",
  ].join("\r\n");
  expect(parseReportBlock(response)).toEqual({
    conclusion: "The plain label form parses.",
    why: "A Windows worker wrote CRLF lines.",
    blockers: "none",
    checks: null,
    notes: null,
    deferred: null,
  });
});

// Usefulness: verifies a lone label name in prose outside the block supplies no value (issue #1989).
test("parseReportBlock keeps a plain heading label name in prose outside the block as prose", () => {
  const response = [
    "The report format is:",
    "",
    "Notes",
    "This paragraph is prose, not a label value.",
    "",
    "Conclusion",
    "done",
    "",
    "Why",
    "ok",
    "",
    "Blockers",
    "none",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    notes: null,
  });
});

// Usefulness: verifies a lone label name with no Conclusion line supplies no block (issue #1989).
test("parseReportBlock keeps a plain heading label name with no Conclusion line as prose", () => {
  const response = "The format is:\n\nNotes\nNothing changed.";
  expect(parseReportBlock(response)).toBeNull();
  expect(missingRequiredReportLabels(response)).toEqual([]);
});

// Usefulness: verifies a plain label name with trailing text stays prose (issue #1989).
test("parseReportBlock keeps a plain heading label name with trailing text as prose", () => {
  expect(
    parseReportBlock("Conclusion: done\nWhy: ok\nBlockers: none\nNotes is a section."),
  ).toMatchObject({ notes: null });
  expect(parseReportBlock("Conclusion\ndone\nWhy: ok\nBlockers: none")).toMatchObject({
    conclusion: "done",
  });
});

// Usefulness: verifies a fenced lone label name stays text, a fence guard no other test covers.
test("parseReportBlock keeps a plain heading label inside a fenced code block as text", () => {
  const response = [
    "Conclusion: done",
    "Why: ok",
    "Blockers: none",
    "```",
    "Conclusion",
    "Why",
    "```",
  ].join("\n");
  expect(parseReportBlock(response)).toMatchObject({ conclusion: "done", why: "ok" });
});

// Usefulness: verifies the plain heading form is no bold form, so a multi-part turn keeps it.
test("parsesOnlyWithBoldLabels is false for a plain heading report", () => {
  expect(parsesOnlyWithBoldLabels("Conclusion\ndone\nWhy\nok\nBlockers\nnone")).toBe(false);
});

// Usefulness: verifies the fail-closed helper is true only when the report needs bold labels. A
// plain report never fails closed for a multi-part turn (issue #1483).
test("parsesOnlyWithBoldLabels is true only for a bold-only report", () => {
  expect(parsesOnlyWithBoldLabels("**Conclusion:** done\n**Why:** ok\n**Blockers:** none")).toBe(
    true,
  );
  expect(
    parsesOnlyWithBoldLabels("Conclusion: done\n**Checks:** tests passed\nWhy: ok\nBlockers: none"),
  ).toBe(true);
  expect(parsesOnlyWithBoldLabels(REPORT)).toBe(false);
});

// Usefulness: verifies the multipart guard reads main's plain parse on the original CRLF text, so
// the retry cannot make a CRLF report bypass the guard (issue #2078 review).
test("reportForResult keeps the multipart refusal for a CRLF plain report", () => {
  const response = "Conclusion: done\r\nWhy: ok\r\nBlockers: none\r\n";
  expect(parsesOnlyWithBoldLabels(response)).toBe(true);
  expect(reportForResult(response, true)).toBeNull();
});

// Usefulness: verifies only the six report labels gain a bold form. A bold Verdict line stays
// unknown and never turns the block into an accept (issue #1483).
test("parseVerdict keeps a bold Verdict line unknown", () => {
  expect(parseVerdict("Conclusion: done\nWhy: ok\nBlockers: none\n**Verdict:** accept")).toBe(
    "unknown",
  );
  expect(parseVerdict("Conclusion: done\nWhy: ok\nBlockers: none\n**Verdict:** reject")).toBe(
    "unknown",
  );
});

const reportValues = (conclusion, why, blockers, checks = null, notes = null, deferred = null) => ({
  conclusion,
  why,
  blockers,
  checks,
  notes,
  deferred,
});

const PARSEABLE_SHAPES = [
  [REPORT, reportValues("done", "tests pass", "none")],
  [
    `${REPORT}\nNotes: tidy the helper later\nDeferred: migrate the legacy path`,
    reportValues(
      "done",
      "tests pass",
      "none",
      null,
      "tidy the helper later",
      "migrate the legacy path",
    ),
  ],
  [`${REPORT}\nChecks:\nNotes:\nDeferred:`, reportValues("done", "tests pass", "none")],
  [
    `${REPORT}\nChecks: npm test, npm run lint`,
    reportValues("done", "tests pass", "none", "npm test, npm run lint"),
  ],
  [
    `${REPORT}\nNotes:\n- item one\n- item two`,
    reportValues("done", "tests pass", "none", null, "item one; item two"),
  ],
  [
    "Conclusion: done\nWhy:\n- **Tests:** pass\n- **Lint:** clean\nBlockers: none",
    reportValues("done", "**Tests:** pass; **Lint:** clean", "none"),
  ],
  [
    "Conclusion: done\nWhy:\n- **Config.** a\n- **Unverified.**\n  - **Overrides:** b\n  - **Version:** c\nBlockers: none",
    reportValues(
      "done",
      "**Config.** a; **Unverified.**, **Overrides:** b, **Version:** c",
      "none",
    ),
  ],
  [
    "Conclusion: done\nWhy:\n1. **No lint config.** a\n2. **Stale config.** b\nBlockers: none",
    reportValues("done", "**No lint config.** a; **Stale config.** b", "none"),
  ],
  [
    "Conclusion: done\nWhy: I found three stale claims and updated each one.\n- **Prompt:** a\n- **Reference doc:** b\nBlockers: none",
    reportValues(
      "done",
      "I found three stale claims and updated each one.; **Prompt:** a; **Reference doc:** b",
      "none",
    ),
  ],
  [
    "Conclusion: done\nWhy: ok\nBlockers: none\n- real blocker",
    reportValues("done", "ok", "none; real blocker"),
  ],
  [
    "Conclusion: done\nWhy: tests pass\n\nDesign settled in ADR 0031:\n- **Non-limit failure:** a\n- **Pagination:** b\n\nBlockers: none",
    reportValues(
      "done",
      "tests pass; Design settled in ADR 0031: **Non-limit failure:** a; **Pagination:** b",
      "none",
    ),
  ],
  [
    "Conclusion: done\nWhy: the checks pass\n- **Unit:** pass\n- **Lint:** clean\n\n**Reviewer notes.**\n- **Eight-page ceiling:** a\n- **Continuation:** b\n\nBlockers: none",
    reportValues(
      "done",
      "the checks pass; **Unit:** pass; **Lint:** clean; **Reviewer notes.**: **Eight-page ceiling:** a; **Continuation:** b",
      "none",
    ),
  ],
  [
    `${REPORT}\nNotes: keep this\n\n- item one\n- item two`,
    reportValues("done", "tests pass", "none", null, "keep this; item one; item two"),
  ],
  [
    `${REPORT}\nNotes: first pass\nNotes: second pass`,
    reportValues("done", "tests pass", "none", null, "second pass"),
  ],
  [
    `Conclusion: earlier\nWhy: old\nBlockers: old\nprose\n${REPORT}`,
    reportValues("done", "tests pass", "none"),
  ],
  [
    "conclusion: done\nWHY: tests pass\nblockers: none\nchecks: npm test\nnotes: later\ndeferred: out",
    reportValues("done", "tests pass", "none", "npm test", "later", "out"),
  ],
  [
    `${REPORT}\nChecks:\n\nsummary\n- item\nVerdict: accept`,
    reportValues("done", "tests pass", "none", "summary: item"),
  ],
  [
    "Conclusion: done\nWhy:\n- **Privacy:** none touched\n- **Checks:** `pnpm test` ran 80 files, 1382 passed\n- **PR description:** updated\n\nBlockers:\n- **Workers Builds:** pending\n\nChecks: `pnpm test` 80 files/1382 passed",
    reportValues(
      "done",
      "**Privacy:** none touched; **Checks:** `pnpm test` ran 80 files, 1382 passed; **PR description:** updated",
      "**Workers Builds:** pending",
      "`pnpm test` 80 files/1382 passed",
    ),
  ],
  [
    "Conclusion: done\nWhy: x\n\nSteps:\n- **Deferred:** c\nBlockers: none",
    reportValues("done", "x; Steps: **Deferred:** c", "none"),
  ],
  [
    `${REPORT}\nNotes:\n- a: one\n- b: two:\n  - x\n  - y\n  More prose under b.\n- c: three`,
    reportValues(
      "done",
      "tests pass",
      "none",
      null,
      "a: one; b: two:, x, y More prose under b.; c: three",
    ),
  ],
  [
    `${REPORT}\nNotes: tidy later\n* * *`,
    reportValues("done", "tests pass", "none", null, "tidy later"),
  ],
  [`${REPORT}\nVerdict: accept\n*emphasis* note`, reportValues("done", "tests pass", "none")],
  [`${REPORT}\nNotes:\n*file*`, reportValues("done", "tests pass", "none")],
  [
    "Conclusion: done\nWhy: measured figures\nChecks: cmd\n| grep x\nBlockers: none",
    reportValues("done", "measured figures", "none", "cmd"),
  ],
];

// Usefulness: verifies every shape that parses on origin/main yields the same report after the
// bold-label and unlabeled-Conclusion rules, so no existing parse regresses (issue #1483). The
// expected values were recorded from the origin/main parser.
test("parseReportBlock keeps the origin/main report for every existing parseable shape", () => {
  for (const [shape, expected] of PARSEABLE_SHAPES) {
    expect(parseReportBlock(shape), shape).toEqual(expected);
  }
});

// Usefulness: verifies every bold-label twin yields the same report, verdict, and acceptance result
// as its plain twin. The bold form changes no parse or gate outcome (issue #1483).
test("parseReportBlock gives a bold twin the same result as its plain twin", () => {
  for (const [shape] of PARSEABLE_SHAPES) {
    const bold = shape.replace(/^(Conclusion|Why|Blockers|Checks|Notes|Deferred):/gim, "**$1:**");
    expect(parseReportBlock(bold), bold).toEqual(parseReportBlock(shape));
    expect(parseVerdict(bold), bold).toBe(parseVerdict(shape));
    expect(acceptanceFailure(bold) === null, bold).toBe(acceptanceFailure(shape) === null);
  }
});

// Usefulness: verifies a pipe line with no delimiter row below it keeps the origin/main outcome.
// The pipeline continuation and the non-table shapes must not become null.
test("parseReportBlock keeps a pipe line with no delimiter row", () => {
  expect(
    parseReportBlock(
      "Conclusion: done\nWhy: measured figures\nChecks: cmd\n| grep x\nBlockers: none",
    ),
  ).toMatchObject({ checks: "cmd" });
  expect(parseReportBlock("Conclusion: done\nWhy: a | b\nBlockers: none")).toMatchObject({
    why: "a | b",
  });
  expect(parseReportBlock("Conclusion: done\nWhy: x\na | b\nc | d\nBlockers: none")).toMatchObject({
    why: "x",
  });
  expect(parseReportBlock("Conclusion: done\nWhy: x\n---\nBlockers: none")).toMatchObject({
    why: "x",
  });
  expect(
    parseReportBlock("a | b\n--- | ---\n1 | 2\nConclusion: done\nWhy: x\nBlockers: none"),
  ).toMatchObject({ why: "x" });
});

// Usefulness: verifies a parsed report whose Why points at the paragraph above names Why, the
// missing-result case of issue #1907.
test("outsideBlockReportLabels names a label that points above the block", () => {
  const response = [
    "The runner environment holds no `SUBFAILED` line.",
    "",
    "Conclusion: the required check failed",
    "Why: the inference above, from the runner env",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual(["Why"]);
});

// Usefulness: verifies two labels that each point above the block are both named, in report order
// (issue #1907).
test("outsideBlockReportLabels names two labels that point above the block", () => {
  const response = [
    "The inference sits in the paragraph above.",
    "",
    "Conclusion: done",
    "Why: the inference above",
    "Blockers: none",
    "Notes: see above",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual(["Why", "Notes"]);
});

// Usefulness: verifies a pointer to the closing block itself is named, so a label that sends the
// parent outside the block is detected (issue #1907).
test("outsideBlockReportLabels names a pointer to the text before the closing block", () => {
  const response = [
    "The gate listing holds no failing line.",
    "",
    "Conclusion: done",
    "Why: the evidence before the closing block",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual(["Why"]);
});

// Usefulness: verifies the documented exception returns no label for one label and one quoted
// paragraph before the block (issue #1907).
test("outsideBlockReportLabels keeps the quoted-text exception", () => {
  const response = [
    "> The gate listing holds no `SUBFAILED` line.",
    "",
    "Conclusion: the required check failed",
    "Why: the quoted cause above",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies the documented exception returns no label for one label and two paragraphs
// before the block, so the documented format stays reportable (issue #1907).
test("outsideBlockReportLabels keeps the multi-paragraph exception", () => {
  const response = [
    "The runner environment holds no failing line.",
    "",
    "The gate listing shows every job green.",
    "",
    "Conclusion: the required check failed",
    "Why: the evidence above",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies the reviewer mode names a pointer after quoted text or two paragraphs,
// because a reviewer turn has no exception (issue #1910).
test("outsideBlockReportLabels names a reviewer pointer after the exception text", () => {
  const quoted = [
    "> The runner environment holds no failing line.",
    "",
    "Conclusion: the required check failed",
    "Why: the quoted evidence above",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(quoted, parseReportBlock(quoted), { exception: false })).toEqual([
    "Why",
  ]);
  const paragraphs = [
    "The runner environment holds no failing line.",
    "",
    "The gate listing shows every job green.",
    "",
    "Conclusion: the required check failed",
    "Why: the evidence above",
    "Blockers: none",
  ].join("\n");
  expect(
    outsideBlockReportLabels(paragraphs, parseReportBlock(paragraphs), { exception: false }),
  ).toEqual(["Why"]);
});

// Usefulness: verifies a comparison right after `above` stays unmatched (issue #1907).
test("outsideBlockReportLabels leaves a comparison after above out", () => {
  for (const value of [
    "the coverage is above target",
    "the coverage is above the limit",
    "the coverage is above 80 %",
  ]) {
    const response = `The gate listing is green.\n\nConclusion: done\nWhy: ${value}\nBlockers: none`;
    expect(outsideBlockReportLabels(response, parseReportBlock(response)), value).toEqual([]);
  }
});

// Usefulness: verifies a pointer that names a block label before or after above stays internal
// (issue #1907).
test("outsideBlockReportLabels leaves a pointer that names a block label out", () => {
  const after = `The gate listing is green.\n\nConclusion: done\nWhy: as shown above in Conclusion\nBlockers: none`;
  expect(outsideBlockReportLabels(after, parseReportBlock(after))).toEqual([]);
  const before = `The gate listing is green.\n\nConclusion: done\nWhy: see the Why line above\nBlockers: none`;
  expect(outsideBlockReportLabels(before, parseReportBlock(before))).toEqual([]);
});

// Usefulness: verifies the outside-block signal fires for a pointer inside a folded label item, so
// an item lead is item text and not an internal cross-reference (issue #2014 review). The plain and
// bold leads both count.
test("outsideBlockReportLabels names a pointer inside a folded label item", () => {
  for (const lead of [
    "- Checks: see the test results before the closing block.",
    "- **Checks:** see the test results before the closing block.",
  ]) {
    const response = `The test results sit above this block.\n\nConclusion: done\nWhy:\n- Finding 1: one\n${lead}\n\nBlockers: none\nChecks: pnpm test passed`;
    expect(outsideBlockReportLabels(response, parseReportBlock(response)), lead).toEqual(["Why"]);
  }
});

// Usefulness: verifies a folded item lead raises the outside-block signal at every fold position,
// so a nested sub-item, a prose-led item, and their bold forms all keep the signal (issue #2014
// review). The lead is item text wherever the fold places it.
test("outsideBlockReportLabels names a folded label item at every fold position", () => {
  const preamble = "The test results sit above this block.\n\n";
  const pointer = "see the test results before the closing block.";
  const responses = [
    `Conclusion: done\nWhy:\n- Validation\n  - Checks: ${pointer}\nBlockers: none\nChecks: pnpm test passed`,
    `Conclusion: done\nWhy:\n- Validation\n  - **Checks:** ${pointer}\nBlockers: none\nChecks: pnpm test passed`,
    `Conclusion: done\nWhy: validated\n\nValidation\n- Checks: ${pointer}\nBlockers: none\nChecks: pnpm test passed`,
    `Conclusion: done\nWhy: validated\n\nValidation\n- **Checks:** ${pointer}\nBlockers: none\nChecks: pnpm test passed`,
  ];
  for (const response of responses) {
    const full = preamble + response;
    expect(parseReportBlock(full), response).not.toBeNull();
    expect(outsideBlockReportLabels(full, parseReportBlock(full)), response).toEqual(["Why"]);
  }
});

// Usefulness: verifies a label name inside inline prose stays an internal reference after a
// colon, so only the start of a dash item is a folded item lead (issue #2014 review, ADR 0139).
test("outsideBlockReportLabels keeps a label name after prose punctuation internal", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: The test results are listed above: Checks: all three jobs passed.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a wrapped item sentence stays in one piece, so the pointer and the label
// name of the same sentence reach the same check as on main (issue #2014 review). The first shape
// points outside; the second names a field inside.
test("outsideBlockReportLabels keeps a wrapped item sentence in one piece", () => {
  const pointer = [
    "The test results sit above this block.",
    "",
    "Conclusion: done",
    "Why:",
    "- Checks: See the test results before",
    "  the closing block.",
    "Blockers: none",
    "Checks: pnpm test passed",
  ].join("\n");
  expect(outsideBlockReportLabels(pointer, parseReportBlock(pointer))).toEqual(["Why"]);
  const internal = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why:",
    "- As listed above",
    "  in Checks, all three jobs passed.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(internal, parseReportBlock(internal))).toEqual([]);
});

// Usefulness: verifies one text per label reaches the check, so a label name in a pointer's value
// keeps the pointer internal even when another item holds it (issue #2014 review, ADR 0139).
test("outsideBlockReportLabels judges the whole label value once", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: All three jobs passed, as listed above.",
    "- See the Checks field for the exact counts.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies the whole label value reaches one check with each item lead removed, so an
// inline mention keeps the value internal while an item lead cannot shield a pointer (issue #2014
// review, ADR 0139). The last shape is the observable lead removal.
test("outsideBlockReportLabels judges the whole value with each item lead removed", () => {
  const sameValue = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: **Checks:** is listed above with the exact counts.",
    "- **Checks:** Run links are archived.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(sameValue, parseReportBlock(sameValue))).toEqual([]);
  const pointer = [
    "The test results sit above this block.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: **Checks:** is listed above with the exact counts.",
    "- **Checks:** see the test results before the closing block.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(pointer, parseReportBlock(pointer))).toEqual([]);
  const pointerOnly = [
    "The test results sit above this block.",
    "",
    "Conclusion: done",
    "Why: The results follow",
    "- Checks: see the test results before the closing block.",
    "Blockers: none",
    "Checks: pnpm test passed",
  ].join("\n");
  expect(outsideBlockReportLabels(pointerOnly, parseReportBlock(pointerOnly))).toEqual(["Why"]);
});

// Usefulness: verifies the separator before a dash lead stays, so removing a lead never joins the
// words around it and the internal reference survives (issue #2014 review, ADR 0139).
test("outsideBlockReportLabels keeps the separator before a dash item lead", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Notes: archived logs",
    "Why: See the results as listed above in Notes",
    "- **Checks**:CI logs are archived.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a lead belongs only to the value its own dash item folded into, so the same
// spelling in another label's list never strips an inline mention (issue #2014 review, ADR 0139).
test("outsideBlockReportLabels keeps a lead matched to its own label value", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: **Checks:** is listed above with the exact counts.",
    "Blockers: none",
    "Notes:",
    "- **Checks:** Run links are archived.",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a code-formatted label name inside inline text stays an internal reference,
// so the base ADR 0139 result holds when the named field is in the same block (issue #2014 review).
test("outsideBlockReportLabels keeps a code-formatted inline label mention internal", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: `Checks:` is listed above with the exact counts.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a label mention with a colon after a preposition stays an internal
// reference, so the base outside-block result holds when the named field is in the same block
// (issue #2014 review, ADR 0139).
test("outsideBlockReportLabels keeps a label mention with a colon after a preposition", () => {
  const response = [
    "The gate listing is green.",
    "",
    "Conclusion: done",
    "Checks: all three jobs passed",
    "Why: As listed above in Checks: all three jobs passed.",
    "Blockers: none",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a comparison in another label keeps the quoted-text exception (issue #1907).
test("outsideBlockReportLabels keeps the quoted-text exception with a comparison label", () => {
  const response = [
    "> The gate listing holds no `SUBFAILED` line.",
    "",
    "Conclusion: the required check failed",
    "Why: the evidence above",
    "Blockers: none",
    "Checks: the coverage is above target",
  ].join("\n");
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a value that points nowhere stays unmatched (issue #1907).
test("outsideBlockReportLabels leaves a value that points nowhere out", () => {
  const response =
    "The gate listing is green.\n\nConclusion: done\nWhy: tests pass\nBlockers: none";
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies whitespace-only text before the block counts as no outside text, so the
// pointer names no label (issue #1918).
test("outsideBlockReportLabels leaves a pointer out when only whitespace precedes the block", () => {
  const response = `\n   \n\nConclusion: done\nWhy: the evidence above\nBlockers: none`;
  expect(outsideBlockReportLabels(response, parseReportBlock(response))).toEqual([]);
});

// Usefulness: verifies a null report names no label, so the field stays off a turn whose report
// does not parse (issue #1907).
test("outsideBlockReportLabels returns no label for a null report", () => {
  expect(outsideBlockReportLabels("Conclusion: done\nWhy: the evidence above", null)).toEqual([]);
});

// A task that holds report label lines, as a plain-copy response needs.
const COPIED_TASK = [
  "Conclusion: TASK-LABEL-CONCLUSION-1914",
  "Why: TASK-LABEL-WHY-1914",
  "Blockers: none",
  "Checks: TASK-LABEL-CHECKS-1914",
].join("\n");

// Usefulness: verifies each copied task value names its label, in report order, and the shared
// value none names none (issue #1914).
test("copiedTaskReportLabels names each label copied from the init task", () => {
  const response = COPIED_TASK;
  expect(copiedTaskReportLabels(parseReportBlock(response), COPIED_TASK)).toEqual([
    "Conclusion",
    "Why",
    "Checks",
  ]);
});

// Usefulness: verifies the copied-label check folds the task and the report through the same retry,
// so identical values from one blank-line continuation compare equal (issue #2078 review).
test("copiedTaskReportLabels names a value copied through the blank-line retry", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- item",
    "",
    "  continuation",
    "- extra",
    "Blockers: none",
    "Checks: npm test",
    "Notes:",
    "- first",
    "",
    "  more",
    "- second",
    "Deferred: none",
  ].join("\n");
  const task = ["Notes:", "- first", "", "  more", "- second"].join("\n");
  const report = parseReportBlock(response);
  expect(report).toMatchObject({ notes: "first more; second" });
  expect(copiedTaskReportLabels(report, task, response)).toEqual(["Notes"]);
});

// Usefulness: verifies a task with the issue shape still names an unchanged copy in a retried
// report, so main's copy detection is not missed (issue #2078 review).
test("copiedTaskReportLabels keeps a copy when the task has the issue shape", () => {
  const task = ["Notes:", "- first", "", "  more"].join("\n");
  const response = [
    "Conclusion: done",
    "Why:",
    "- item",
    "",
    "  continuation",
    "- extra",
    "Blockers: none",
    "Checks: npm test",
    "Notes: first",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).toMatchObject({ notes: "first" });
  expect(copiedTaskReportLabels(report, task, response)).toEqual(["Notes"]);
});

// Usefulness: verifies a blank line under a bare Notes heading stays, so a copied Notes value is
// still named when the Why retry runs (issue #2078 review).
test("copiedTaskReportLabels keeps a copied Notes value across the Why retry", () => {
  const response = [
    "Conclusion: done",
    "Why:",
    "- item",
    "",
    "  continuation",
    "- extra",
    "Blockers: none",
    "Checks: npm test",
    "Notes",
    "  first paragraph",
    "",
    "  second paragraph",
  ].join("\n");
  const task = "Notes: first paragraph";
  const report = parseReportBlock(response);
  expect(report).toMatchObject({ notes: "first paragraph" });
  expect(copiedTaskReportLabels(report, task, response)).toEqual(["Notes"]);
});

// Usefulness: verifies a partial task block supplies each label value it holds, so a copied
// Conclusion and Why name both labels (issue #1914).
test("copiedTaskReportLabels reads each label value of a partial task block", () => {
  const task = "Conclusion: Investigate the failure\nWhy: Report the cause";
  const response = [
    "Conclusion: Investigate the failure",
    "Why: Report the cause",
    "Blockers: none",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(report, task)).toEqual(["Conclusion", "Why"]);
});

// Usefulness: verifies a table in the init task does not hide the folded values of its other
// labels, so an exact copy of Why is still named (issue #2014 review).
test("copiedTaskReportLabels reads a folded task label beside a table", () => {
  const task = [
    "Conclusion: task conclusion",
    "Why:",
    "- 12 passed",
    "Blockers: none",
    "Notes:",
    "| a | b |",
    "| --- | --- |",
  ].join("\n");
  const response = "Conclusion: worker conclusion\nWhy: 12 passed\nBlockers: none";
  expect(copiedTaskReportLabels(parseReportBlock(response), task)).toEqual(["Why"]);
});

// Usefulness: verifies a report whose values differ from the task carries no label, so the parent
// reads an ordinary report (issue #1914).
test("copiedTaskReportLabels leaves a report whose values differ out", () => {
  const response = [
    "Conclusion: the change landed",
    "Why: the new test passes",
    "Blockers: none",
    "Checks: pnpm test",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(report, COPIED_TASK)).toEqual([]);
});

// Usefulness: verifies a fenced task label line supplies no value, as ADR 0136 decision 1 states
// (issue #1914).
test("copiedTaskReportLabels reads no value from a fenced task line", () => {
  const task = ["```", "Conclusion: FENCED-CONCLUSION-1914", "Why: FENCED-WHY-1914", "```"].join(
    "\n",
  );
  const response = [
    "Conclusion: FENCED-CONCLUSION-1914",
    "Why: FENCED-WHY-1914",
    "Blockers: none",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(report, task)).toEqual([]);
});

// Usefulness: verifies a task value of none supplies no comparison, because a correct report can
// hold it (issue #1914).
test("copiedTaskReportLabels skips a task value of none", () => {
  const task = "Conclusion: none\nWhy: TASK-WHY-1914\nBlockers: none";
  const response = "Conclusion: none\nWhy: TASK-WHY-1914\nBlockers: none";
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(report, task)).toEqual(["Why"]);
});

// Usefulness: verifies a task Verdict line supplies no comparison, because accept is a normal
// reviewer answer (issue #1914).
test("copiedTaskReportLabels reads no task Verdict line", () => {
  const task = "Conclusion: TASK-CONCLUSION-1914\nWhy: TASK-WHY-1914\nVerdict: accept";
  const response = [
    "Conclusion: the fix passes",
    "Why: the new test passes",
    "Blockers: none",
    "Verdict: accept",
  ].join("\n");
  const report = parseReportBlock(response);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(report, task)).toEqual([]);
});

// Usefulness: verifies a null report, a missing task, and a label-free task each name no label (issue #1914).
test("copiedTaskReportLabels returns no label without a report or a task value", () => {
  const report = parseReportBlock(COPIED_TASK);
  expect(report).not.toBeNull();
  expect(copiedTaskReportLabels(null, COPIED_TASK)).toEqual([]);
  expect(copiedTaskReportLabels(report, null)).toEqual([]);
  expect(copiedTaskReportLabels(report, "fix the flaky test")).toEqual([]);
});
