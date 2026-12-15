import { expect, test } from "vite-plus/test";
import {
  consolidationCalls,
  consolidationMatchCalls,
  consolidationMergePrompt,
  consolidationPrompt,
  parseFindings,
  parseMergedFindings,
} from "../../src/batch/audit-prompts.mjs";

function fenced(value) {
  return `Reasoning before the document.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;
}

// Usefulness: the findings parser accepts the fenced document.
// It rejects prose, so a malformed audit is a failure rather than an empty success.
test("findings parse only from a valid fenced document", () => {
  expect(parseFindings("no document")).toBeNull();
  expect(parseFindings(fenced({ findings: [] }))).toEqual([]);
  expect(parseFindings(fenced({ findings: [{ title: "T", body: "B", evidence: "E" }] }))).toEqual([
    { title: "T", body: "B", evidence: "E", existingIssue: null },
  ]);
  expect(parseFindings(fenced({ findings: [{ title: "", body: "B" }] }))).toBeNull();
});

// Usefulness: the consolidation prompt keeps compact issue rows and unindented findings.
test("the consolidation prompt uses compact issue rows and unindented findings", () => {
  const prompt = consolidationPrompt({
    auditId: "audit-1",
    revision: "abc123",
    findings: [
      { reviewer: "claude", finding: { title: "One", body: "Body", evidence: "a.mjs:1" } },
    ],
    issues: [
      { number: 12, title: "Open item", state: "OPEN", url: "https://example/12" },
      { number: 34, title: "Closed item", state: "CLOSED", url: "https://example/34" },
    ],
  });
  expect(prompt).toContain("#12 [OPEN] Open item\n#34 [CLOSED] Closed item");
  expect(prompt).toContain(
    '[{"id":0,"reviewer":"claude","title":"One","body":"Body","evidence":"a.mjs:1"}]',
  );
  expect(prompt).not.toContain('"number": 12');
  expect(prompt).not.toContain('\n  "reviewer"');
});

// Usefulness: a single oversized finding stays within the byte bound and marks the cut text.
test("a consolidation prompt over the bound clips one oversized finding", () => {
  const calls = consolidationCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [
      {
        reviewer: "claude",
        finding: { title: "Huge", body: "z".repeat(70_000), evidence: "a.mjs:1" },
      },
    ],
    issues: [{ number: 1, title: "Issue", state: "OPEN", url: "https://example/1" }],
  });
  expect(calls).toHaveLength(1);
  expect(Buffer.byteLength(calls[0].prompt, "utf8")).toBeLessThanOrEqual(64_000);
  expect(calls[0].prompt).toContain("[truncated]");
});

// Usefulness: the issue group shrinks before a finding is clipped, so no text is cut early.
test("a match call shrinks the issue group before it clips a finding", () => {
  const finding = {
    id: 0,
    reviewer: "claude",
    title: "Big",
    body: "q".repeat(62_500),
    evidence: "e",
  };
  const issues = [
    { number: 1, title: "I" + "a".repeat(240), state: "OPEN", url: "https://example/1" },
    { number: 2, title: "J" + "b".repeat(240), state: "OPEN", url: "https://example/2" },
  ];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [finding],
    issues,
  });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(Buffer.byteLength(call.prompt, "utf8")).toBeLessThanOrEqual(64_000);
    expect(call.issues).toHaveLength(1);
    expect(call.clippedIds).toEqual([]);
    expect(call.findings[0].body).toBe(finding.body);
    expect(call.prompt).not.toContain("[truncated]");
  }
});

// Usefulness: a multiline focus stays within 8,000 bytes in its escaped rendered form.
test("a multiline focus is clipped on its escaped rendered form", () => {
  const focus = "line\u2028".repeat(1200) + "tail\u2029";
  const prompt = consolidationMergePrompt({
    auditId: "audit-1",
    revision: "abc123",
    findings: [],
    focus,
  });
  const match = prompt.match(/The operator focus was: ([\s\S]*?)\n\nUnmatched reviewer findings/);
  expect(match).not.toBeNull();
  const rendered = match[1];
  expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(8000);
  expect(rendered).toContain("[truncated]");
  expect(rendered).not.toContain("\u2028");
});

// Usefulness: phase-2b parsing keeps the origin consolidation guards on every reply.
test("phase-2b parsing keeps the origin consolidation guards", () => {
  const base = { sources: [0], title: "T", body: "B", evidence: "E" };
  const doc = (findings) => fenced({ findings });
  expect(parseMergedFindings(doc([base]))).toEqual([
    { sources: [0], title: "T", body: "B", evidence: "E", existingIssue: null },
  ]);
  expect(parseMergedFindings(doc([{ ...base, title: "" }]))).toBeNull();
  expect(parseMergedFindings(doc([{ ...base, body: "   " }]))).toBeNull();
  expect(parseMergedFindings(doc([{ ...base, title: "t".repeat(257) }]))).toBeNull();
  expect(parseMergedFindings(doc([{ sources: [0], title: "T" }]))).toBeNull();
  expect(parseMergedFindings(doc([{ sources: [0], title: 1, body: "B" }]))).toBeNull();
  expect(parseMergedFindings(doc([null]))).toBeNull();
  expect(parseMergedFindings(doc([{ ...base, evidence: null }]))).toEqual([
    { sources: [0], title: "T", body: "B", evidence: "", existingIssue: null },
  ]);
  expect(parseMergedFindings(doc([{ ...base, existingIssue: "7" }]))).toBeNull();
  expect(
    parseMergedFindings(
      doc(Array.from({ length: 101 }, (_, index) => ({ ...base, sources: [index] }))),
    ),
  ).toBeNull();
});
