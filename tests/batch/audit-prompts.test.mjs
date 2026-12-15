import { expect, test } from "vite-plus/test";
import {
  consolidationCalls,
  consolidationPrompt,
  parseFindings,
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

// Usefulness: the consolidation prompt keeps compact issue rows and unindented findings within the bound.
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
    '[{"reviewer":"claude","title":"One","body":"Body","evidence":"a.mjs:1"}]',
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
