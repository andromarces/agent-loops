import { expect, test } from "vite-plus/test";
import {
  consolidationCalls,
  consolidationLinkedMatchCalls,
  consolidationMatchCalls,
  consolidationMergeCalls,
  consolidationMergePrompt,
  consolidationPrompt,
  parseFindings,
  parseMergedFindings,
} from "../../src/batch/audit-prompts.mjs";
import { escapeLineSeparators } from "../../src/prompts/escape.mjs";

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

function tableIssues(count = 999) {
  return Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    title: `Issue ${String(index + 1).padStart(4, "0")} ${"x".repeat(60)}`,
    state: index % 2 === 0 ? "OPEN" : "CLOSED",
    url: `https://example/${index + 1}`,
  }));
}

function tableFindingTitle(index) {
  return `Finding ${String(index).padStart(4, "0")} `.padEnd(60, "t");
}

function tableFindings(count, bodyBytes, evidenceBytes, startId = 0) {
  return Array.from({ length: count }, (_, index) => ({
    id: startId + index,
    reviewer: "claude",
    title: tableFindingTitle(startId + index),
    body: "b".repeat(bodyBytes),
    evidence: "e".repeat(evidenceBytes),
  }));
}

function escapedBytes(text) {
  return Buffer.byteLength(escapeLineSeparators(text), "utf8");
}

function promptFindings(prompt) {
  const marker = "Reviewer findings, supplied by the runtime as JSON:\n";
  const start = prompt.indexOf(marker);
  expect(start).not.toBe(-1);
  const line = prompt.slice(start + marker.length).split("\n", 1)[0];
  return JSON.parse(line);
}

function mergePromptFindings(prompt) {
  const marker = "Unmatched reviewer findings, supplied by the runtime as JSON:\n";
  const start = prompt.indexOf(marker);
  expect(start).not.toBe(-1);
  const line = prompt.slice(start + marker.length).split("\n", 1)[0];
  return JSON.parse(line);
}

function promptRows(prompt, linked = false) {
  const lead = linked
    ? "Phase-one linked issues, supplied by the runtime as compact rows with matched finding titles:\n"
    : "Open and closed issues of the repository, supplied by the runtime as compact rows:\n";
  const start = prompt.indexOf(lead);
  expect(start).not.toBe(-1);
  const rest = prompt.slice(start + lead.length);
  const end = rest.indexOf("\n\nRules:");
  expect(end).not.toBe(-1);
  return rest.slice(0, end).split("\n");
}

function issueRow(issue) {
  return escapeLineSeparators(
    `#${issue.number} [${String(issue.state).toUpperCase()}] ${issue.title}`,
  );
}

function matchPairSet(calls) {
  const pairs = new Set();
  for (const call of calls) {
    const ids = promptFindings(call.prompt).map((finding) => finding.id);
    for (const row of promptRows(call.prompt)) {
      for (const id of ids) pairs.add(`${id}|${row}`);
    }
  }
  return pairs;
}

function expectedMatchPairs(findings, issues) {
  const pairs = new Set();
  for (const finding of findings) {
    for (const issue of issues) pairs.add(`${finding.id}|${issueRow(issue)}`);
  }
  return pairs;
}

function linkedTripleSet(calls, issues) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const triples = new Set();
  for (const call of calls) {
    const ids = promptFindings(call.prompt).map((finding) => finding.id);
    for (const row of promptRows(call.prompt, true)) {
      const match = row.match(/^#(\d+) \[(?:OPEN|CLOSED)\] /);
      expect(match).not.toBeNull();
      const number = Number(match[1]);
      const issue = byNumber.get(number);
      expect(issue).toBeDefined();
      const remainder = row.slice(match[0].length);
      expect(remainder.startsWith(issue.title)).toBe(true);
      const suffix = remainder.slice(issue.title.length);
      let title = null;
      if (suffix !== "") {
        const prefix = " (matched findings: ";
        expect(suffix.startsWith(prefix) && suffix.endsWith(")")).toBe(true);
        title = suffix.slice(prefix.length, -1);
      }
      for (const id of ids) triples.add(`${id}|${number}|${title}`);
    }
  }
  return triples;
}

function expectedLinkedTriples(findings, issues) {
  const triples = new Set();
  for (const finding of findings) {
    for (const issue of issues) {
      for (const title of issue.findings) {
        triples.add(`${finding.id}|${issue.number}|${title}`);
      }
    }
  }
  return triples;
}

function expectSetEqual(actual, expected) {
  expect([...actual].sort()).toEqual([...expected].sort());
}

function totalPromptBytes(calls) {
  return calls.reduce((sum, call) => sum + Buffer.byteLength(call.prompt, "utf8"), 0);
}

function expectPromptsWithinBound(calls) {
  for (const call of calls) {
    expect(Buffer.byteLength(call.prompt, "utf8")).toBeLessThanOrEqual(64_000);
  }
}

const TRUNCATION_MARKER = "...[truncated]";

function findingItemForPrompt(finding) {
  return {
    id: finding.id,
    reviewer: finding.reviewer,
    title: finding.title,
    body: finding.body,
    evidence: finding.evidence,
  };
}

function expectedClippedValue(original, field, finding, fitsMarked) {
  const chars = Array.from(original);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const prefix = chars.slice(0, middle).join("");
    const candidate =
      prefix === "" ? "" : prefix === original ? original : `${prefix}${TRUNCATION_MARKER}`;
    if (fitsMarked(candidate)) low = middle;
    else high = middle - 1;
  }
  const prefix = chars.slice(0, low).join("");
  if (prefix === "") return "";
  return prefix === original ? original : `${prefix}${TRUNCATION_MARKER}`;
}

function exactBoundaryEmojiText(findingBase, measure, limit, extra) {
  const capacity = limit - measure(findingBase) - Buffer.byteLength(TRUNCATION_MARKER);
  const pad = capacity % 4;
  const count = (capacity - pad) / 4;
  return "x".repeat(pad) + "😀".repeat(count + extra);
}

// Usefulness: the first table row covers every finding-issue pair within the prompt bound.
test("table row one keeps every finding paired with every issue within the bound", () => {
  const issues = tableIssues();
  const findings = tableFindings(100, 200, 100);
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(5);
  expect(totalPromptBytes(calls)).toBe(302_166);
  expectPromptsWithinBound(calls);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: the second table row needs at most ten calls and keeps every finding-issue pair.
test("table row two splits findings within ten calls and covers every pair", () => {
  const issues = tableIssues();
  const findings = tableFindings(100, 300, 200);
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(6);
  expect(totalPromptBytes(calls)).toBe(362_974);
  expectPromptsWithinBound(calls);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: the two-halves plan is chosen when it uses fewer prompt bytes.
test("the two-halves plan wins when it uses fewer prompt bytes", () => {
  const issues = tableIssues();
  const findings = tableFindings(100, 280, 100);
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(6);
  expect(totalPromptBytes(calls)).toBe(326_974);
  expectPromptsWithinBound(calls);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: the third table row needs at most five calls, each holding the full body.
test("table row three keeps the full body under five calls and covers every pair", () => {
  const issues = tableIssues();
  const findings = tableFindings(1, 3000, 70_000);
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(3);
  expect(totalPromptBytes(calls)).toBe(183_749);
  expectPromptsWithinBound(calls);
  for (const call of calls) {
    expect(promptFindings(call.prompt)[0].body).toBe(findings[0].body);
    expect(call.clippedIds).toContain(0);
  }
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: small, large, and over-bound findings together still meet every issue row.
test("a mix of small, large, and over-bound findings pairs every finding with every issue", () => {
  const issues = tableIssues(140);
  const findings = [
    ...tableFindings(3, 20, 10, 0),
    ...tableFindings(4, 5000, 1000, 3),
    ...tableFindings(2, 30_000, 5000, 7),
    ...tableFindings(1, 3000, 70_000, 9),
    ...tableFindings(1, 70_000, 100, 10),
  ];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls.length).toBeGreaterThan(1);
  expectPromptsWithinBound(calls);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: link calls pair every finding with every issue number and matched title.
test("linked match calls pair every finding with every issue number and title", () => {
  const linkedIssues = Array.from({ length: 30 }, (_, index) => ({
    number: index + 1,
    title: `Linked issue ${index + 1}`,
    state: index % 2 === 0 ? "OPEN" : "CLOSED",
    findings: [`Matched title ${index + 1}a`, `Matched title ${index + 1}b`],
  }));
  const findings = [
    ...tableFindings(2, 20, 10, 0),
    ...tableFindings(1, 30_000, 1000, 2),
    ...tableFindings(1, 3000, 70_000, 3),
  ];
  const calls = consolidationLinkedMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    linkedIssues,
  });
  expect(calls.length).toBeGreaterThan(1);
  expectPromptsWithinBound(calls);
  expectSetEqual(
    linkedTripleSet(calls, linkedIssues),
    expectedLinkedTriples(findings, linkedIssues),
  );
  for (const call of calls) {
    if (call.clippedIds.length === 0) continue;
    expect(escapedBytes(JSON.stringify(promptFindings(call.prompt)))).toBeLessThanOrEqual(32_000);
  }
});

// Usefulness: a finding that fits the bound sends full text beside rows even at one row per call.
test("a fitting finding is never clipped even when each call holds one row", () => {
  const issues = Array.from({ length: 10 }, (_, index) => ({
    number: index + 1,
    title: `Row ${String(index + 1).padStart(2, "0")} ${"r".repeat(60)}`,
    state: "OPEN",
    url: `https://example/${index + 1}`,
  }));
  const title = "Fitting finding";
  const basePrompt = consolidationPrompt({
    auditId: "audit-1",
    revision: "abc123",
    findings: [{ id: 0, reviewer: "claude", title, body: "", evidence: "e" }],
    issues: [],
  });
  const oneRowPrompt = consolidationPrompt({
    auditId: "audit-1",
    revision: "abc123",
    findings: [{ id: 0, reviewer: "claude", title, body: "", evidence: "e" }],
    issues: [issues[0]],
  });
  const baseBytes = Buffer.byteLength(basePrompt, "utf8");
  const rowBytes = Buffer.byteLength(oneRowPrompt, "utf8") - baseBytes;
  const body = "q".repeat(64_000 - baseBytes - rowBytes - 1);
  const findings = [{ id: 0, reviewer: "claude", title, body, evidence: "e" }];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(issues.length);
  expectPromptsWithinBound(calls);
  for (const call of calls) {
    expect(call.clippedIds).toEqual([]);
    expect(promptFindings(call.prompt)[0].body).toBe(body);
    expect(call.prompt).not.toContain("[truncated]");
  }
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: a clipped finding stays within half the bound and shares calls across rows.
test("a clipped match finding stays within half the bound and shares rows in one call", () => {
  const issues = tableIssues(30);
  const findings = [
    {
      id: 0,
      reviewer: "claude",
      title: "Clipped",
      body: "b".repeat(100),
      evidence: "e".repeat(70_000),
    },
  ];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].issues.length).toBeGreaterThan(1);
  expect(calls[0].clippedIds).toEqual([0]);
  expectPromptsWithinBound(calls);
  const parsed = promptFindings(calls[0].prompt);
  expect(escapedBytes(JSON.stringify(parsed))).toBeLessThanOrEqual(32_000);
  expect(escapedBytes(JSON.stringify(parsed[0]))).toBeLessThanOrEqual(32_000);
  expect(parsed[0].body).toBe(findings[0].body);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: a clipped finding still fits beside the largest row that needs the clip.
test("a clipped match finding fits beside the largest row that needs the clip", () => {
  const largeRow = {
    number: 1,
    title: "L".repeat(40_000),
    state: "OPEN",
    url: "https://example/1",
  };
  const issues = [
    largeRow,
    ...tableIssues(20).map((issue) => ({ ...issue, number: issue.number + 1 })),
  ];
  const findings = [
    {
      id: 0,
      reviewer: "claude",
      title: "Clipped",
      body: "b".repeat(3000),
      evidence: "e".repeat(70_000),
    },
  ];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls.length).toBeGreaterThan(1);
  expectPromptsWithinBound(calls);
  for (const call of calls) {
    expect(call.clippedIds).toEqual([0]);
    expect(promptFindings(call.prompt)[0].body).toBe(findings[0].body);
    expect(escapedBytes(JSON.stringify(promptFindings(call.prompt)))).toBeLessThanOrEqual(32_000);
  }
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: a long clipped row must not shrink the clip of a short-row call.
test("a long clipped row keeps the half-bound clip in a short-row match and link call", () => {
  const finding = {
    id: 0,
    reviewer: "claude",
    title: "Clipped",
    body: "b".repeat(3000),
    evidence: "e".repeat(70_000),
  };
  const longTitle = "L".repeat(60_000);
  const matchIssues = [
    { number: 1, title: "Short row", state: "OPEN", url: "https://example/1" },
    { number: 2, title: longTitle, state: "OPEN", url: "https://example/2" },
  ];
  const matchCalls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [finding],
    issues: matchIssues,
  });
  expect(matchCalls).toHaveLength(2);
  expectPromptsWithinBound(matchCalls);
  const matchShort = matchCalls.find((call) => call.issues.some((issue) => issue.number === 1));
  const matchLong = matchCalls.find((call) => call.issues.some((issue) => issue.number === 2));
  expect(matchShort).toBeDefined();
  expect(matchLong).toBeDefined();
  expect(matchShort.clippedIds).toEqual([0]);
  expect(matchLong.clippedIds).toEqual([0]);
  expect(promptFindings(matchShort.prompt)[0].body).toBe(finding.body);
  expect(escapedBytes(JSON.stringify(promptFindings(matchShort.prompt)))).toBe(32_000);
  expect(promptFindings(matchLong.prompt)[0].body).not.toBe(finding.body);
  expectSetEqual(matchPairSet(matchCalls), expectedMatchPairs([finding], matchIssues));

  const linkedIssues = [
    { number: 1, title: "Short issue", state: "OPEN", findings: ["Short matched"] },
    { number: 2, title: longTitle, state: "OPEN", findings: ["Long matched"] },
  ];
  const linkedCalls = consolidationLinkedMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [finding],
    linkedIssues,
  });
  expect(linkedCalls).toHaveLength(2);
  expectPromptsWithinBound(linkedCalls);
  const linkedShort = linkedCalls.find((call) => call.issues.some((issue) => issue.number === 1));
  const linkedLong = linkedCalls.find((call) => call.issues.some((issue) => issue.number === 2));
  expect(linkedShort).toBeDefined();
  expect(linkedLong).toBeDefined();
  expect(linkedShort.clippedIds).toEqual([0]);
  expect(linkedLong.clippedIds).toEqual([0]);
  expect(promptFindings(linkedShort.prompt)[0].body).toBe(finding.body);
  expect(escapedBytes(JSON.stringify(promptFindings(linkedShort.prompt)))).toBe(32_000);
  expect(promptFindings(linkedLong.prompt)[0].body).not.toBe(finding.body);
  expectSetEqual(
    linkedTripleSet(linkedCalls, linkedIssues),
    expectedLinkedTriples([finding], linkedIssues),
  );
});

// Usefulness: a match clip cuts at whole characters and keeps the longest fitting prefix.
test("a match clip keeps the longest whole-character body and evidence prefix", () => {
  const title = "Emoji boundary";
  const shortIssue = { number: 1, title: "Short row", state: "OPEN", url: "https://example/1" };
  const matchLimit = 32_000;
  const matchMeasure = (finding) => escapedBytes(JSON.stringify([findingItemForPrompt(finding)]));
  const bodyBase = { id: 0, reviewer: "claude", title, body: "", evidence: "" };
  const bodyText = exactBoundaryEmojiText(bodyBase, matchMeasure, matchLimit, 40_000);
  const bodyFinding = { ...bodyBase, body: bodyText };
  const expectedBody = expectedClippedValue(
    bodyText,
    "body",
    bodyFinding,
    (candidate) => matchMeasure({ ...bodyFinding, body: candidate, evidence: "" }) <= matchLimit,
  );
  const bodyCalls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [bodyFinding],
    issues: [shortIssue],
  });
  expect(bodyCalls).toHaveLength(1);
  expect(bodyCalls[0].clippedIds).toEqual([0]);
  expectPromptsWithinBound(bodyCalls);
  const parsedBody = promptFindings(bodyCalls[0].prompt)[0];
  expect(parsedBody.body).toBe(expectedBody);
  expect(parsedBody.body.endsWith(TRUNCATION_MARKER)).toBe(true);
  expect(parsedBody.body).not.toBe(bodyText);

  const bodyForEvidence = { id: 0, reviewer: "claude", title, body: "b".repeat(10), evidence: "" };
  const evidenceText = exactBoundaryEmojiText(bodyForEvidence, matchMeasure, matchLimit, 40_000);
  const evidenceFinding = { ...bodyForEvidence, evidence: evidenceText };
  const expectedEvidence = expectedClippedValue(
    evidenceText,
    "evidence",
    evidenceFinding,
    (candidate) => matchMeasure({ ...evidenceFinding, evidence: candidate }) <= matchLimit,
  );
  const evidenceCalls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [evidenceFinding],
    issues: [shortIssue],
  });
  expect(evidenceCalls).toHaveLength(1);
  expect(evidenceCalls[0].clippedIds).toEqual([0]);
  expectPromptsWithinBound(evidenceCalls);
  const parsedEvidence = promptFindings(evidenceCalls[0].prompt)[0];
  expect(parsedEvidence.body).toBe(evidenceFinding.body);
  expect(parsedEvidence.evidence).toBe(expectedEvidence);
  expect(parsedEvidence.evidence.endsWith(TRUNCATION_MARKER)).toBe(true);
  expect(parsedEvidence.evidence).not.toBe(evidenceText);
});

// Usefulness: a merge clip cuts at whole characters and keeps the longest fitting prefix.
test("a merge clip keeps the longest whole-character body and evidence prefix", () => {
  const title = "Emoji boundary";
  const mergeLimit = 64_000;
  const mergeMeasure = (finding) =>
    Buffer.byteLength(
      consolidationMergePrompt({
        auditId: "audit-1",
        revision: "abc123",
        findings: [finding],
      }),
      "utf8",
    );
  const bodyBase = { id: 0, reviewer: "claude", title, body: "", evidence: "" };
  const bodyText = exactBoundaryEmojiText(bodyBase, mergeMeasure, mergeLimit, 1000);
  const bodyFinding = { ...bodyBase, body: bodyText };
  const expectedBody = expectedClippedValue(
    bodyText,
    "body",
    bodyFinding,
    (candidate) => mergeMeasure({ ...bodyFinding, body: candidate, evidence: "" }) <= mergeLimit,
  );
  const bodyCalls = consolidationMergeCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [bodyFinding],
  });
  expect(bodyCalls).toHaveLength(1);
  expect(bodyCalls[0].clippedIds).toEqual([0]);
  const parsedBody = mergePromptFindings(bodyCalls[0].prompt)[0];
  expect(parsedBody.body).toBe(expectedBody);
  expect(parsedBody.body.endsWith(TRUNCATION_MARKER)).toBe(true);
  expect(parsedBody.body).not.toBe(bodyText);

  const bodyForEvidence = { id: 0, reviewer: "claude", title, body: "b".repeat(10), evidence: "" };
  const evidenceText = exactBoundaryEmojiText(bodyForEvidence, mergeMeasure, mergeLimit, 1000);
  const evidenceFinding = { ...bodyForEvidence, evidence: evidenceText };
  const expectedEvidence = expectedClippedValue(
    evidenceText,
    "evidence",
    evidenceFinding,
    (candidate) => mergeMeasure({ ...evidenceFinding, evidence: candidate }) <= mergeLimit,
  );
  const evidenceCalls = consolidationMergeCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings: [evidenceFinding],
  });
  expect(evidenceCalls).toHaveLength(1);
  expect(evidenceCalls[0].clippedIds).toEqual([0]);
  const parsedEvidence = mergePromptFindings(evidenceCalls[0].prompt)[0];
  expect(parsedEvidence.body).toBe(evidenceFinding.body);
  expect(parsedEvidence.evidence).toBe(expectedEvidence);
  expect(parsedEvidence.evidence.endsWith(TRUNCATION_MARKER)).toBe(true);
  expect(parsedEvidence.evidence).not.toBe(evidenceText);
});

// Usefulness: an over-bound body is clipped with its marker and named in clippedIds.
test("an over-bound body is clipped with the marker and named in clippedIds", () => {
  const issues = tableIssues(5);
  const findings = [
    { id: 0, reviewer: "claude", title: "Huge body", body: "z".repeat(70_000), evidence: "ev" },
  ];
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls.length).toBeGreaterThan(0);
  expectPromptsWithinBound(calls);
  for (const call of calls) {
    expect(call.clippedIds).toEqual([0]);
    const parsed = promptFindings(call.prompt)[0];
    expect(parsed.body).toContain("[truncated]");
    expect(parsed.body.length).toBeLessThan(findings[0].body.length);
    expect(parsed.evidence).toBe("");
  }
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
});

// Usefulness: multibyte text and line separators match the rendered size within the bound.
test("multibyte text and line separators keep every rendered prompt within the bound", () => {
  const issues = Array.from({ length: 80 }, (_, index) => ({
    number: index + 1,
    title: `测 ${String(index + 1).padStart(3, "0")} ${"x".repeat(50)}`,
    state: index % 2 === 0 ? "OPEN" : "CLOSED",
    url: `https://example/${index + 1}`,
  }));
  const findings = Array.from({ length: 20 }, (_, index) => ({
    id: index,
    reviewer: "claude",
    title: `T 测${index}`,
    body: index === 0 ? " 测".repeat(30_000) : " 测a".repeat(800),
    evidence: index === 0 ? "".repeat(70_000) : "e 测",
  }));
  const calls = consolidationMatchCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
    issues,
  });
  expect(calls.length).toBeGreaterThan(1);
  expectPromptsWithinBound(calls);
  expectSetEqual(matchPairSet(calls), expectedMatchPairs(findings, issues));
  for (const call of calls) {
    expect(call.prompt).not.toContain(" ");
    expect(call.prompt).not.toContain("");
  }
});

// Usefulness: a merge clipper keeps the body full while it fits and fills the bound with evidence.
test("a merge call keeps the body full and clips evidence to the full bound", () => {
  const findings = [
    {
      id: 0,
      reviewer: "claude",
      title: "Merge huge",
      body: "b".repeat(3000),
      evidence: "e".repeat(70_000),
    },
  ];
  const calls = consolidationMergeCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].clippedIds).toEqual([0]);
  expect(Buffer.byteLength(calls[0].prompt, "utf8")).toBeLessThanOrEqual(64_000);
  const parsed = mergePromptFindings(calls[0].prompt)[0];
  expect(parsed.body).toBe(findings[0].body);
  expect(parsed.evidence).toContain("[truncated]");
  expect(Buffer.byteLength(parsed.evidence, "utf8")).toBeGreaterThan(32_000);
});

// Usefulness: a merge call holds at most one hundred findings and every id appears once.
test("two hundred small findings split into merge calls of at most one hundred", () => {
  const findings = Array.from({ length: 200 }, (_, index) => ({
    id: index,
    reviewer: "claude",
    title: `Small ${index}`,
    body: `Body ${index}`,
    evidence: "e",
  }));
  const calls = consolidationMergeCalls({
    auditId: "audit-1",
    revision: "abc123",
    findings,
  });
  expect(calls.length).toBeGreaterThanOrEqual(2);
  const seen = new Set();
  for (const call of calls) {
    expect(call.findings.length).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(call.prompt, "utf8")).toBeLessThanOrEqual(64_000);
    const ids = mergePromptFindings(call.prompt).map((finding) => finding.id);
    for (const id of ids) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  }
  expect(seen.size).toBe(200);
  expect([...seen].sort((left, right) => left - right)).toEqual(
    Array.from({ length: 200 }, (_, index) => index),
  );
});

// Usefulness: an empty finding beside an over-bound row reports the prompt-bound error.
test("a match prompt throws when even an empty finding does not fit beside a row", () => {
  const hugeRow = { number: 1, title: "x".repeat(64_000), state: "OPEN", url: "https://example/1" };
  expect(() =>
    consolidationMatchCalls({
      auditId: "audit-1",
      revision: "abc123",
      findings: [{ id: 0, reviewer: "claude", title: "F", body: "b", evidence: "e" }],
      issues: [hugeRow],
    }),
  ).toThrow("the consolidation prompt cannot fit within its byte bound");
});
