// The reviewer and consolidation prompts of an audit, and the parsers for their replies.
import { escapeLineSeparators } from "../prompts/escape.mjs";

const MAX_TITLE_LENGTH = 256;
const MAX_FINDINGS = 100;

export function parseFindings(response) {
  if (typeof response !== "string") return null;
  const candidates = [];
  for (const match of response.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)) {
    candidates.push(match[1]);
  }
  const trimmed = response.trim();
  if (trimmed.startsWith("{")) candidates.push(trimmed);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    let value;
    try {
      value = JSON.parse(candidates[index]);
    } catch {
      continue;
    }
    if (value !== null && typeof value === "object" && Array.isArray(value.findings)) {
      const findings = normalizeFindings(value.findings);
      if (findings !== null) return findings;
    }
  }
  return null;
}

/**
 * The audit selection over the separate assistant messages of one turn, for one audit phase: the
 * last message whose text the phase parser accepts, or the final message when none parses. The
 * reviewer phase parses with parseFindings, each match phase with parseMatches, and the merge
 * phase with parseMergedFindings. No Markdown report parsing takes part; leading and trailing
 * whitespace of the selected text does not matter.
 * @param {string[]} messages
 * @param {(text: string) => unknown} [parse]
 * @returns {string}
 */
export function selectAuditMessage(messages, parse = parseFindings) {
  const texts = (Array.isArray(messages) ? messages : []).filter(
    (text) => typeof text === "string",
  );
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    if (parse(texts[index]) !== null) return texts[index];
  }
  return texts.at(-1) ?? "";
}

function normalizeFindings(raw) {
  if (raw.length > MAX_FINDINGS) return null;
  const findings = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (typeof entry.title !== "string" || typeof entry.body !== "string") return null;
    const title = entry.title.trim();
    const body = entry.body.trim();
    if (title === "" || body === "" || title.length > MAX_TITLE_LENGTH) return null;
    const evidence = typeof entry.evidence === "string" ? entry.evidence.trim() : "";
    let existingIssue = null;
    if (entry.existingIssue !== undefined && entry.existingIssue !== null) {
      if (!Number.isSafeInteger(entry.existingIssue) || entry.existingIssue < 1) return null;
      existingIssue = entry.existingIssue;
    }
    findings.push({ title, body, evidence, existingIssue });
  }
  return findings;
}

export function auditPrompt({ revision, base, kind, focus = null }) {
  const focusText = typeof focus === "string" && focus.trim() !== "" ? focus.trim() : null;
  const goal =
    focusText === null
      ? "Report any item someone can act on, defects included. Do not report praise or general observations."
      : `The only goal of this audit is: ${focusText}`;
  return escapeLineSeparators(`You are reviewer ${kind} of one read-only project audit. Audit revision ${revision} of the base branch ${base} in this work tree.

Do not change a tracked file or an untracked file that Git does not ignore, and do not change Git state. Do not write to GitHub or any remote: do not create, edit, comment on, label, or close an issue or a pull request, and do not push. Read-only queries are allowed. ${goal}

Return exactly one fenced json code block with this document:
{"findings":[{"title":"...","body":"...","evidence":"..."}]}

Rules for the document:
- One finding per item. Do not repeat a finding under two titles.
- The title is a concise issue title of at most 256 characters.
- The body states the item, where it occurs, and why someone can act on it.
- The evidence names the files, symbols, inputs, or commands that support the finding.
- If the revision has no item to report, return an empty findings array.
- Put the document before any other closing text, and include no other fenced json block.`);
}

export const CONSOLIDATION_PROMPT_BYTE_LIMIT = 64_000;
export const CONSOLIDATION_FOCUS_BYTE_LIMIT = 8_000;
const TRUNCATION_MARKER = "...[truncated]";

function clipText(text, fitsCandidate) {
  if (fitsCandidate(text)) return text;
  const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;
  let low = 0;
  let high = text.length;
  while (low < high) {
    let middle = Math.ceil((low + high) / 2);
    if (
      middle > 0 &&
      middle < text.length &&
      isHigh(text.charCodeAt(middle - 1)) &&
      isLow(text.charCodeAt(middle))
    ) {
      middle -= 1;
    }
    if (middle <= low) {
      const code = text.codePointAt(low);
      middle = low + (code > 0xffff ? 2 : 1);
    }
    if (middle >= high) break;
    if (fitsCandidate(text.slice(0, middle))) low = middle;
    else high = middle;
  }
  if (low > 0 && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff) {
    low -= 1;
  }
  return text.slice(0, low);
}

function clippedFocus(focus) {
  const raw = typeof focus === "string" && focus.trim() !== "" ? focus.trim() : null;
  if (raw === null) return null;
  if (Buffer.byteLength(escapeLineSeparators(raw), "utf8") <= CONSOLIDATION_FOCUS_BYTE_LIMIT) {
    return raw;
  }
  const clipped = clipText(
    raw,
    (candidate) =>
      Buffer.byteLength(escapeLineSeparators(`${candidate}${TRUNCATION_MARKER}`), "utf8") <=
      CONSOLIDATION_FOCUS_BYTE_LIMIT,
  );
  return `${clipped}${TRUNCATION_MARKER}`;
}

function normalizeFindingItem(entry, index) {
  const nested = entry !== null && typeof entry === "object" && entry.finding !== undefined;
  const source = nested ? (entry.finding ?? {}) : (entry ?? {});
  return {
    id: Number.isSafeInteger(entry?.id) ? entry.id : index,
    reviewer: typeof entry?.reviewer === "string" ? entry.reviewer : "",
    title: String(source.title ?? ""),
    body: String(source.body ?? ""),
    evidence: typeof source.evidence === "string" ? source.evidence : "",
  };
}

function findingJson(findings) {
  return JSON.stringify(
    findings.map(({ id, reviewer, title, body, evidence }) => ({
      id,
      reviewer,
      title,
      body,
      evidence,
    })),
  );
}

function issueRows(issues) {
  return issues
    .map(({ number, title, state }) => `#${number} [${String(state).toUpperCase()}] ${title}`)
    .join("\n");
}

function matchPromptText({ auditId, revision, findings, issues, focus = null, linked = false }) {
  const focusText = clippedFocus(focus);
  const rows = linked ? linkedIssueRows(issues) : issueRows(issues);
  const issueLead = linked
    ? "Phase-one linked issues, supplied by the runtime as compact rows with matched finding titles:"
    : "Open and closed issues of the repository, supplied by the runtime as compact rows:";
  return escapeLineSeparators(`You are the consolidation matcher of audit run ${auditId} on revision ${revision}. Match reviewer findings to existing issues.

The operator focus was: ${focusText === null ? "none supplied" : focusText}

Reviewer findings, supplied by the runtime as JSON:
${findingJson(findings)}

${issueLead}
${rows}

Rules:
- Compare every finding with every supplied issue, open or closed, and return a match entry only when a supplied issue covers the finding.
- Keep every item someone can act on that any reviewer reported, even an item outside the focus. Do not drop a finding because it is not a defect.
- Use the finding id from the JSON and the issue number from the compact rows.
- Do not merge or retitle findings, and never create, edit, comment on, label, or close an issue yourself. The runtime makes every remote write.

Return exactly one fenced json code block with this document:
{"matches":[{"id":3,"existingIssue":12}]}

Include only matches, and include no other fenced json block.`);
}

function linkedIssueRow(issue, titles) {
  const matched = Array.isArray(titles) ? titles : [];
  const suffix = matched.length === 0 ? "" : ` (matched findings: ${matched.join(", ")})`;
  return `#${issue.number} [${String(issue.state).toUpperCase()}] ${issue.title}${suffix}`;
}

function linkedIssueRows(linkedIssues) {
  return linkedIssues.map((issue) => linkedIssueRow(issue, issue.findings)).join("\n");
}

function mergePromptText({ auditId, revision, findings, focus = null }) {
  const focusText = clippedFocus(focus);
  return escapeLineSeparators(`You are the consolidation merger of audit run ${auditId} on revision ${revision}. Merge the unmatched reviewer findings into one issue set.

The operator focus was: ${focusText === null ? "none supplied" : focusText}

Unmatched reviewer findings, supplied by the runtime as JSON:
${findingJson(findings)}

Rules:
- Merge findings that describe the same item into one merged finding.
- Keep every item someone can act on that any reviewer reported, even an item outside the focus. Do not drop a finding because it is not a defect.
- List every finding id that feeds a merged finding in its sources array.
- Never create, edit, comment on, label, or close an issue yourself, because the runtime makes every remote write.
- Keep an issue title at most 256 characters, and state the item, its location, and why someone can act on it in the body.

Return exactly one fenced json code block with this document:
{"findings":[{"sources":[1,2],"title":"...","body":"...","evidence":"..."}]}

Include every finding id in exactly one sources array, and include no other fenced json block.`);
}

const promptFits = (text) => Buffer.byteLength(text, "utf8") <= CONSOLIDATION_PROMPT_BYTE_LIMIT;

export function consolidationPrompt({ auditId, revision, findings, issues, focus = null }) {
  const items = findings.map(normalizeFindingItem);
  return matchPromptText({ auditId, revision, findings: items, issues, focus });
}

export function consolidationMergePrompt({ auditId, revision, findings, focus = null }) {
  const items = findings.map(normalizeFindingItem);
  return mergePromptText({ auditId, revision, findings: items, focus });
}

function splitInHalf(items) {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

function markClipped(originalText, candidate) {
  if (candidate === originalText) return candidate;
  return candidate === "" ? "" : `${candidate}${TRUNCATION_MARKER}`;
}

function findingItemBytes(finding) {
  const text = JSON.stringify({
    id: finding.id,
    reviewer: finding.reviewer,
    title: finding.title,
    body: finding.body,
    evidence: finding.evidence,
  });
  return Buffer.byteLength(escapeLineSeparators(text), "utf8");
}

function clipFindingToCap(finding, capBytes) {
  const bytesFor = (body, evidence) => findingItemBytes({ ...finding, body, evidence });
  const emptyBytes = bytesFor("", "");
  if (emptyBytes > capBytes) {
    throw new Error("the consolidation prompt cannot fit within its byte bound");
  }
  const fullBytes = bytesFor(finding.body, finding.evidence);
  if (fullBytes <= capBytes) return { finding, itemBytes: fullBytes, clipped: false };
  if (bytesFor(finding.body, "") <= capBytes) {
    const evidence = clipText(
      finding.evidence,
      (candidate) => bytesFor(finding.body, markClipped(finding.evidence, candidate)) <= capBytes,
    );
    const keptEvidence = markClipped(finding.evidence, evidence);
    const clippedFinding = { ...finding, evidence: keptEvidence };
    return {
      finding: clippedFinding,
      itemBytes: bytesFor(clippedFinding.body, keptEvidence),
      clipped: keptEvidence !== finding.evidence,
    };
  }
  const body = clipText(
    finding.body,
    (candidate) => bytesFor(markClipped(finding.body, candidate), "") <= capBytes,
  );
  const keptBody = markClipped(finding.body, body);
  const clippedFinding = { ...finding, body: keptBody, evidence: "" };
  return {
    finding: clippedFinding,
    itemBytes: bytesFor(keptBody, ""),
    clipped: keptBody !== finding.body,
  };
}

function linkedAtomicRows(issues) {
  const rows = [];
  for (const issue of issues) {
    const titles = Array.isArray(issue.findings) ? issue.findings : [];
    if (titles.length === 0) {
      rows.push({ ...issue, findings: [] });
      continue;
    }
    for (const title of titles) rows.push({ ...issue, findings: [title] });
  }
  return rows;
}

function matchRowText(row, linked) {
  return linked ? linkedIssueRow(row, row.findings) : issueRows([row]);
}

function packRowGroups(rows, rowBytes, budget, indexes = null) {
  const groups = [];
  let current = null;
  const count = indexes === null ? rows.length : indexes.length;
  for (let position = 0; position < count; position += 1) {
    const index = indexes === null ? position : indexes[position];
    const row = rows[index];
    const bytes = rowBytes[index];
    if (current === null) {
      current = { rows: [row], bytes };
      continue;
    }
    const combined = current.bytes + 1 + bytes;
    if (combined > budget) {
      groups.push(current);
      current = { rows: [row], bytes };
    } else {
      current.rows.push(row);
      current.bytes = combined;
    }
  }
  if (current !== null) groups.push(current);
  return groups;
}

function planMatchCalls({ auditId, revision, findings, issues, focus = null, linked = false }) {
  const items = findings.map(normalizeFindingItem);
  if (items.length === 0 || issues.length === 0) return [];
  const atomicRows = linked ? linkedAtomicRows(issues) : issues.map((issue) => ({ ...issue }));
  if (atomicRows.length === 0) return [];
  const render = (findingBatch, rowGroup) =>
    matchPromptText({
      auditId,
      revision,
      findings: findingBatch,
      issues: rowGroup,
      focus,
      linked,
    });
  const baseBytes = Buffer.byteLength(
    matchPromptText({ auditId, revision, findings: [], issues: [], focus, linked }),
    "utf8",
  );
  const rowBytes = atomicRows.map((row) =>
    Buffer.byteLength(escapeLineSeparators(matchRowText(row, linked)), "utf8"),
  );
  let maxRowBytes = 0;
  for (const bytes of rowBytes) if (bytes > maxRowBytes) maxRowBytes = bytes;
  const itemBytesCache = new WeakMap();
  const itemBytesOf = (item) => {
    let value = itemBytesCache.get(item);
    if (value === undefined) {
      value = findingItemBytes(item);
      itemBytesCache.set(item, value);
    }
    return value;
  };
  const extraBytes = (batch) => {
    if (batch.length === 0) return 0;
    let total = batch.length - 1;
    for (const item of batch) total += itemBytesOf(item);
    return total;
  };
  const makeCall = (batch, extra, callRows, callRowsBytes, clippedIds) => ({
    findings: batch,
    issues: callRows,
    clippedIds,
    promptBytes: baseBytes + extra + callRowsBytes,
  });
  const planSingle = (item) => {
    const fullBytes = itemBytesOf(item);
    const fitIndexes = [];
    const clipIndexes = [];
    for (let index = 0; index < atomicRows.length; index += 1) {
      if (baseBytes + fullBytes + rowBytes[index] <= CONSOLIDATION_PROMPT_BYTE_LIMIT) {
        fitIndexes.push(index);
      } else {
        clipIndexes.push(index);
      }
    }
    const calls = [];
    if (fitIndexes.length > 0) {
      const budget = CONSOLIDATION_PROMPT_BYTE_LIMIT - baseBytes - fullBytes;
      const groups = packRowGroups(atomicRows, rowBytes, budget, fitIndexes);
      for (const group of groups) {
        calls.push(makeCall([item], fullBytes, group.rows, group.bytes, []));
      }
    }
    if (clipIndexes.length > 0) {
      const halfCap = CONSOLIDATION_PROMPT_BYTE_LIMIT / 2 - 2;
      const halfClipped = clipFindingToCap(item, halfCap);
      const budget = CONSOLIDATION_PROMPT_BYTE_LIMIT - baseBytes - halfClipped.itemBytes;
      const groups = packRowGroups(atomicRows, rowBytes, budget, clipIndexes);
      for (const group of groups) {
        const cap = Math.min(halfCap, CONSOLIDATION_PROMPT_BYTE_LIMIT - baseBytes - group.bytes);
        const clipped = clipFindingToCap(item, cap);
        calls.push(
          makeCall(
            [clipped.finding],
            clipped.itemBytes,
            group.rows,
            group.bytes,
            clipped.clipped ? [item.id] : [],
          ),
        );
      }
    }
    return {
      calls,
      totalBytes: calls.reduce((sum, call) => sum + call.promptBytes, 0),
    };
  };
  const planGroup = (batch) => {
    if (batch.length === 1) return planSingle(batch[0]);
    const extra = extraBytes(batch);
    const fitsEveryRow = baseBytes + extra + maxRowBytes <= CONSOLIDATION_PROMPT_BYTE_LIMIT;
    if (!fitsEveryRow) {
      const [left, right] = splitInHalf(batch);
      const leftPlan = planGroup(left);
      const rightPlan = planGroup(right);
      return {
        calls: [...leftPlan.calls, ...rightPlan.calls],
        totalBytes: leftPlan.totalBytes + rightPlan.totalBytes,
      };
    }
    const budget = CONSOLIDATION_PROMPT_BYTE_LIMIT - baseBytes - extra;
    const groups = packRowGroups(atomicRows, rowBytes, budget);
    const wholeCalls = groups.map((group) => makeCall(batch, extra, group.rows, group.bytes, []));
    const wholeTotal = wholeCalls.reduce((sum, call) => sum + call.promptBytes, 0);
    if (wholeCalls.length === 1) return { calls: wholeCalls, totalBytes: wholeTotal };
    const [left, right] = splitInHalf(batch);
    const leftPlan = planGroup(left);
    const rightPlan = planGroup(right);
    const halvesTotal = leftPlan.totalBytes + rightPlan.totalBytes;
    if (halvesTotal < wholeTotal) {
      return {
        calls: [...leftPlan.calls, ...rightPlan.calls],
        totalBytes: halvesTotal,
      };
    }
    return { calls: wholeCalls, totalBytes: wholeTotal };
  };
  const plan = planGroup(items);
  return plan.calls.map((call) => {
    const prompt = render(call.findings, call.issues);
    if (!promptFits(prompt)) {
      throw new Error("the consolidation prompt cannot fit within its byte bound");
    }
    return { findings: call.findings, issues: call.issues, prompt, clippedIds: call.clippedIds };
  });
}

/** Plans phase-one match calls by comparing candidate groups with their halves and clipping calls whose rows need it. */
export function consolidationMatchCalls({ auditId, revision, findings, issues, focus = null }) {
  return planMatchCalls({ auditId, revision, findings, issues, focus, linked: false });
}

/** Plans phase-2a linked match calls with the same grouping, row packing, and clipping rules. */
export function consolidationLinkedMatchCalls({
  auditId,
  revision,
  findings,
  linkedIssues,
  focus = null,
}) {
  return planMatchCalls({
    auditId,
    revision,
    findings,
    issues: linkedIssues,
    focus,
    linked: true,
  });
}

/** Plans phase-2b merge calls with at most MAX_FINDINGS findings and full-bound clipping. */
export function consolidationMergeCalls({ auditId, revision, findings, focus = null }) {
  const items = findings.map(normalizeFindingItem);
  if (items.length === 0) return [];
  const render = (findingBatch) =>
    mergePromptText({ auditId, revision, findings: findingBatch, focus });
  const baseBytes = Buffer.byteLength(
    mergePromptText({ auditId, revision, findings: [], focus }),
    "utf8",
  );
  const itemBytesCache = new WeakMap();
  const itemBytesOf = (item) => {
    let value = itemBytesCache.get(item);
    if (value === undefined) {
      value = findingItemBytes(item);
      itemBytesCache.set(item, value);
    }
    return value;
  };
  const extraBytes = (batch) => {
    if (batch.length === 0) return 0;
    let total = batch.length - 1;
    for (const item of batch) total += itemBytesOf(item);
    return total;
  };
  const planned = [];
  const planChunk = (batch) => {
    const extra = extraBytes(batch);
    if (baseBytes + extra <= CONSOLIDATION_PROMPT_BYTE_LIMIT) {
      planned.push({ findings: batch, clippedIds: [] });
      return;
    }
    if (batch.length > 1) {
      const [left, right] = splitInHalf(batch);
      planChunk(left);
      planChunk(right);
      return;
    }
    const clipped = clipFindingToCap(batch[0], CONSOLIDATION_PROMPT_BYTE_LIMIT - baseBytes);
    planned.push({
      findings: [clipped.finding],
      clippedIds: clipped.clipped ? [batch[0].id] : [],
    });
  };
  for (let start = 0; start < items.length; start += MAX_FINDINGS) {
    planChunk(items.slice(start, start + MAX_FINDINGS));
  }
  return planned.map((call) => {
    const prompt = render(call.findings);
    if (!promptFits(prompt)) {
      throw new Error("the consolidation prompt cannot fit within its byte bound");
    }
    return { findings: call.findings, prompt, clippedIds: call.clippedIds };
  });
}

export const consolidationCalls = consolidationMatchCalls;

function parseFencedDocument(response, key, normalize) {
  if (typeof response !== "string") return null;
  const candidates = [];
  for (const match of response.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)) {
    candidates.push(match[1]);
  }
  const trimmed = response.trim();
  if (trimmed.startsWith("{")) candidates.push(trimmed);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    let value;
    try {
      value = JSON.parse(candidates[index]);
    } catch {
      continue;
    }
    if (value !== null && typeof value === "object" && Array.isArray(value[key])) {
      const normalized = normalize(value[key]);
      if (normalized !== null) return normalized;
    }
  }
  return null;
}

function normalizeMatches(raw) {
  const matches = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (!Number.isSafeInteger(entry.id) || entry.id < 0) return null;
    if (!Number.isSafeInteger(entry.existingIssue) || entry.existingIssue < 1) return null;
    matches.push({ id: entry.id, existingIssue: entry.existingIssue });
  }
  return matches;
}

export function parseMatches(response) {
  return parseFencedDocument(response, "matches", normalizeMatches);
}

export function validateMatches(matches, findingIds, issueNumbers) {
  if (matches === null) return null;
  const ids = new Set(findingIds);
  const numbers = new Set(issueNumbers);
  const picked = new Map();
  for (const match of matches) {
    if (!ids.has(match.id) || !numbers.has(match.existingIssue)) return null;
    if (picked.has(match.id)) return null;
    picked.set(match.id, match.existingIssue);
  }
  return [...picked.entries()].map(([id, existingIssue]) => ({ id, existingIssue }));
}

function normalizeMergedFindings(raw) {
  if (raw.length > MAX_FINDINGS) return null;
  const findings = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (typeof entry.title !== "string" || typeof entry.body !== "string") return null;
    const title = entry.title.trim();
    const body = entry.body.trim();
    if (title === "" || body === "" || title.length > MAX_TITLE_LENGTH) return null;
    const evidence = typeof entry.evidence === "string" ? entry.evidence.trim() : "";
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) return null;
    const sources = [];
    for (const id of entry.sources) {
      if (!Number.isSafeInteger(id) || id < 0 || sources.includes(id)) return null;
      sources.push(id);
    }
    let existingIssue = null;
    if (entry.existingIssue !== undefined && entry.existingIssue !== null) {
      if (!Number.isSafeInteger(entry.existingIssue) || entry.existingIssue < 1) return null;
      existingIssue = entry.existingIssue;
    }
    findings.push({ sources, title, body, evidence, existingIssue });
  }
  return findings;
}

export function parseMergedFindings(response) {
  return parseFencedDocument(response, "findings", normalizeMergedFindings);
}

export function validateMergedFindings(findings, findingIds, issueNumbers = []) {
  if (findings === null) return null;
  const ids = new Set(findingIds);
  const numbers = new Set(issueNumbers);
  const seen = new Set();
  for (const finding of findings) {
    if (finding.existingIssue !== null && !numbers.has(finding.existingIssue)) return null;
    for (const id of finding.sources) {
      if (!ids.has(id) || seen.has(id)) return null;
      seen.add(id);
    }
  }
  if (seen.size !== ids.size) return null;
  return findings;
}
