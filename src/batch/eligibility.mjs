// Eligibility refresh of the launch path (ADR 0106 decision 6). A `batch resume` recovery reads
// none. The runtime selects no issue. These checks only skip one, and each skip names its
// evidence. A batch-wide read that fails throws, and the caller decides whether the queue pauses
// (ADR 0106, ADR 0200, ADR 0418).
import { isJsonObject } from "../lib/json.mjs";
import { readGhJson } from "./gh-read.mjs";

const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
const BODY_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+/gi;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCK_LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])( +)(?=\S)/;
const BLOCK_COMMENT = /^ {0,3}<!--/;

/** The content column of a list item start, or null when the line starts no item. */
function listItemColumn(text) {
  const match = LIST_MARKER.exec(text);
  if (match === null) return null;
  return match[1].length + match[2].length + match[3].length;
}

/** True for a line that starts a new block and so ends a paragraph or a quote continuation. */
function isBlockStart(line) {
  return (
    FENCE_OPEN.test(line) ||
    HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    BLOCK_LIST_ITEM.test(line)
  );
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function maskRange(ignored, start, end) {
  for (let index = start; index < end; index += 1) ignored[index] = true;
}

function leadingSpaces(line) {
  return /^ */.exec(line)[0].length;
}

/** The lines of one list item, with the item indent removed from every line that carries it. */
function collectItem(lines, index, column) {
  const itemLines = [lines[index].slice(column)];
  let cursor = index + 1;
  let blank = false;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (line.trim() === "") {
      itemLines.push("");
      blank = true;
      cursor += 1;
      continue;
    }
    if (leadingSpaces(line) >= column) {
      itemLines.push(line.slice(column));
      blank = false;
      cursor += 1;
      continue;
    }
    if (!blank && !isBlockStart(line)) {
      itemLines.push(line);
      cursor += 1;
      continue;
    }
    break;
  }
  return { itemLines, next: cursor };
}

/** The index after a block comment that opens at `index`, or the end of its container. */
function skipCommentBlock(lines, index) {
  let cursor = index;
  while (cursor < lines.length) {
    const close = lines[cursor].includes("-->");
    cursor += 1;
    if (close) break;
  }
  return cursor;
}

/** The paragraph and heading text that counts. List item content is scanned recursively. */
function scanBlocks(lines) {
  const blocks = [];
  const paragraph = [];
  let fence = null;
  let quote = false;
  let index = 0;
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push(paragraph.join("\n"));
    paragraph.length = 0;
  };
  while (index < lines.length) {
    const line = lines[index];
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      index += 1;
      continue;
    }
    if (line.trim() === "") {
      flush();
      quote = false;
      index += 1;
      continue;
    }
    if (quote) {
      if (/^ {0,3}>/.test(line) || !isBlockStart(line)) {
        index += 1;
        continue;
      }
      quote = false;
    }
    if (BLOCK_COMMENT.test(line)) {
      flush();
      quote = false;
      if (line.includes("-->")) {
        const rest = line.slice(line.indexOf("-->") + 3);
        if (rest.trim() !== "") paragraph.push(rest);
        index += 1;
      } else {
        index = skipCommentBlock(lines, index);
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[2][0] === "`" && open[3].includes("`"))) {
      flush();
      fence = { char: open[2][0], length: open[2].length };
      quote = false;
      index += 1;
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      flush();
      quote = true;
      index += 1;
      continue;
    }
    if (THEMATIC_BREAK.test(line)) {
      flush();
      quote = false;
      index += 1;
      continue;
    }
    const column = listItemColumn(line);
    if (column !== null) {
      flush();
      const item = collectItem(lines, index, column);
      blocks.push(...scanBlocks(item.itemLines));
      index = item.next;
      quote = false;
      continue;
    }
    if (HEADING.test(line)) {
      flush();
      blocks.push(line);
      quote = false;
      index += 1;
      continue;
    }
    if (paragraph.length === 0 && /^(?: {4}|\t)/.test(line)) {
      index += 1;
      continue;
    }
    paragraph.push(line);
    index += 1;
  }
  flush();
  return blocks;
}

/** Masks inline code spans, then each closed HTML comment outside them, inside one block. */
function maskInline(text) {
  const ignored = Array.from({ length: text.length }, () => false);
  maskSpansInRun(text, 0, text.length, ignored);
  let index = 0;
  while (index < text.length) {
    if (ignored[index] || !text.startsWith("<!--", index)) {
      index += 1;
      continue;
    }
    const close = text.indexOf("-->", index + 4);
    if (close === -1) {
      index += 1;
      continue;
    }
    maskRange(ignored, index, close + 3);
    index = close + 3;
  }
  let visible = "";
  for (let index = 0; index < text.length; index += 1) {
    visible += ignored[index] ? " " : text[index];
  }
  return visible;
}

function maskSpansInRun(body, start, end, ignored) {
  let index = start;
  while (index < end) {
    if (ignored[index] || body[index] !== "`") {
      index += 1;
      continue;
    }
    let openEnd = index;
    while (openEnd < end && body[openEnd] === "`") openEnd += 1;
    const length = openEnd - index;
    let scan = openEnd;
    let closeEnd = -1;
    while (scan < end) {
      if (ignored[scan] || body[scan] !== "`") {
        scan += 1;
        continue;
      }
      let runEnd = scan;
      while (runEnd < end && body[runEnd] === "`") runEnd += 1;
      if (runEnd - scan === length) {
        closeEnd = runEnd;
        break;
      }
      scan = runEnd;
    }
    if (closeEnd === -1) {
      index = openEnd;
      continue;
    }
    maskRange(ignored, index, closeEnd);
    index = closeEnd;
  }
}

/**
 * The issue numbers that `body` closes in `repository`. A keyword inside inline code, fenced or
 * indented code, a block quote, or an HTML comment names none.
 * @returns {number[]}
 */
export function closingIssueNumbers(body, repository) {
  if (typeof body !== "string" || typeof repository !== "string") return [];
  const [owner, name] = repository.split("/");
  if (!owner || !name) return [];
  const slug = `${escapeRegExp(owner)}/${escapeRegExp(name)}`;
  const reference = new RegExp(
    `^(?:#(\\d+)|${slug}#(\\d+)|https://github\\.com/${slug}/issues/(\\d+))(?!\\w|/)`,
    "i",
  );
  const closed = [];
  for (const block of scanBlocks(body.split("\n"))) {
    const visible = maskInline(block);
    for (const match of visible.matchAll(BODY_KEYWORD)) {
      const found = reference.exec(visible.slice(match.index + match[0].length));
      if (!found) continue;
      const number = Number(found[1] ?? found[2] ?? found[3]);
      if (Number.isInteger(number) && number > 0) closed.push(number);
    }
  }
  return [...new Set(closed)];
}

/** The blocking-issue list of a `blockedBy` reply: the array itself, or the `nodes` or `issues` list of an object. */
export function blockedNumbers(value) {
  if (Array.isArray(value)) return value;
  if (isJsonObject(value)) {
    if (Array.isArray(value.nodes)) return value.nodes;
    if (Array.isArray(value.issues)) return value.issues;
  }
  return null;
}

const isOpen = (state) => String(state).toUpperCase() === "OPEN";

const unverified = (detail) => ({
  ok: false,
  reason: "eligibility-unverified",
  evidence: `the read failed: ${detail}`,
});

/**
 * True when a refusal proves nothing, because an interrupt can have canceled its read. The caller
 * records no outcome then. A refusal with another reason stands (ADR 0418, ADR 0424).
 */
export const unverifiedAfterInterrupt = (interrupted, { reason }) =>
  interrupted && reason === "eligibility-unverified";

/** The refusal of a pull request-number probe, or null when the number is no pull request. */
function probeRefusal(probe, number) {
  if (probe.kind === "pr") {
    return {
      ok: false,
      reason: "is-pull-request",
      evidence: `number ${number} is a pull request`,
    };
  }
  if (probe.kind === "failed") {
    return {
      ok: false,
      reason: "eligibility-unverified",
      evidence: `the pull request lookup failed: ${probe.detail}`,
    };
  }
  return null;
}

// The text of a `gh pr view` reply that proves the number is not a pull request. Any other failed
// reply is a failed lookup and never falls through to the issue read.
const PR_NOT_FOUND = /could not resolve to a pull ?request/i;

async function probePullRequest(gh, number, repo) {
  let value;
  try {
    value = await readGhJson(gh, ["pr", "view", String(number), "--json", "number"], repo);
  } catch (err) {
    if (err?.kind === undefined) return { kind: "failed", detail: err?.message ?? String(err) };
    const reply = err.reply;
    const text = `${reply?.stderr ?? ""} ${reply?.stdout ?? ""}`.trim();
    if (err.kind === "status" && PR_NOT_FOUND.test(text)) return { kind: "none" };
    if (err.kind === "json") {
      return { kind: "failed", detail: "the reply named no pull request number" };
    }
    return { kind: "failed", detail: text || `exit ${reply?.status ?? "unknown"}` };
  }
  if (isJsonObject(value) && Number.isInteger(value.number)) return { kind: "pr" };
  return { kind: "failed", detail: "the reply named no pull request number" };
}

/** One `## Acceptance` heading with at least one list item, and a `## Problem` or `## Scope`. */
export function hasStructuralMinimum(body) {
  if (typeof body !== "string") return false;
  const lines = body.split(/\r?\n/);
  const headings = new Set();
  let acceptanceItems = 0;
  let inAcceptance = false;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      headings.add(heading[1]);
      inAcceptance = heading[1] === "Acceptance";
      continue;
    }
    if (inAcceptance && LIST_ITEM.test(line)) acceptanceItems += 1;
  }
  return (
    headings.has("Acceptance") &&
    acceptanceItems > 0 &&
    (headings.has("Problem") || headings.has("Scope"))
  );
}

/**
 * The repository name and default branch of `repo`, read through `gh repo view`. A non-null
 * `selector` is passed as the repository argument, so the read names that `[HOST/]OWNER/NAME`
 * instead of the remote that `gh` would choose for the work tree.
 * @returns {Promise<{ nameWithOwner: string, defaultBranch: string }>}
 */
export async function readRepositoryIdentity({ gh, repo, selector = null }) {
  const view = await readGhJson(
    gh,
    selector === null
      ? ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"]
      : ["repo", "view", selector, "--json", "nameWithOwner,defaultBranchRef"],
    repo,
  );
  if (!isJsonObject(view) || typeof view.nameWithOwner !== "string") {
    throw new Error("gh repo view returned no repository name");
  }
  if (!isJsonObject(view.defaultBranchRef) || typeof view.defaultBranchRef.name !== "string") {
    throw new Error("gh repo view returned no default branch name");
  }
  return { nameWithOwner: view.nameWithOwner, defaultBranch: view.defaultBranchRef.name };
}

/** The `owner/name` of a closing-reference repository, or null when the entry names none. */
function referenceRepository(reference) {
  const value = reference?.repository;
  if (typeof value?.nameWithOwner === "string") return value.nameWithOwner;
  if (typeof value?.owner?.login === "string" && typeof value?.name === "string") {
    return `${value.owner.login}/${value.name}`;
  }
  return null;
}

/**
 * The owner and name parts of an `owner/name` value, split at its single slash, or null when the
 * value holds anything else. No part is trimmed or normalized here.
 */
function repositoryParts(value) {
  if (typeof value !== "string") return null;
  const parts = value.split("/");
  return parts.length === 2 ? parts : null;
}

/** Whether two owner and name pairs match without case. */
function sameRepository(named, target) {
  return (
    named[0].toLowerCase() === target[0].toLowerCase() &&
    named[1].toLowerCase() === target[1].toLowerCase()
  );
}

/**
 * Whether one closing reference names `repository`: true when its readable identity equals it
 * without case, false when its identity names anything else, and null when the entry holds no
 * repository identity. The comparison trims and normalizes nothing, so a malformed value never
 * matches.
 */
function referenceClosesIssue(reference, repository) {
  const identity = referenceRepository(reference);
  if (identity === null) return null;
  const named = repositoryParts(identity);
  const target = repositoryParts(repository.nameWithOwner);
  if (named === null || target === null) return false;
  return sameRepository(named, target);
}

/**
 * Whether one closing reference names a repository other than `repository`: true when its identity
 * is present, splits into owner and name, and differs from `repository` by either part without
 * case. A missing or unsplittable identity names no other repository, so its number stays excluded.
 */
function referenceNamesOtherRepository(reference, repository) {
  const identity = referenceRepository(reference);
  if (identity === null) return false;
  const named = repositoryParts(identity);
  const target = repositoryParts(repository.nameWithOwner);
  if (named === null || target === null) return false;
  return !sameRepository(named, target);
}

/**
 * The issue numbers that one pull request closes in `repository`, from its closing references, its
 * body keywords when its base is not the default branch, and its commit messages. `referenced`
 * holds every reference number, whatever repository it names. `closed` holds the references whose
 * repository is `repository` without case, plus the body and commit numbers. `unreadable` holds
 * the reference numbers whose repository identity is missing,
 * so the delivery check can fail closed. `incomplete` is true when the commit read reached the
 * API's 250-commit page, so an absent issue is not proven absent.
 * @returns {Promise<{ referenced: Set<number>, closed: Set<number>, unreadable: Set<number>, incomplete: boolean }>}
 */
export async function readPullRequestClosures({
  gh,
  repo,
  number,
  references,
  body,
  baseRefName,
  repository,
}) {
  const referenced = new Set();
  const closed = new Set();
  const unreadable = new Set();
  for (const reference of references ?? []) {
    if (!Number.isInteger(reference?.number)) continue;
    referenced.add(reference.number);
    const matches = referenceClosesIssue(reference, repository);
    if (matches === true) closed.add(reference.number);
    else if (matches === null) unreadable.add(reference.number);
  }
  if (baseRefName !== repository.defaultBranch) {
    for (const issueNumber of closingIssueNumbers(body, repository.nameWithOwner)) {
      closed.add(issueNumber);
    }
  }
  let count = 0;
  for (let page = 1; page <= 3 && count < 250; page += 1) {
    const commits = await readGhJson(
      gh,
      [
        "api",
        `repos/${repository.nameWithOwner}/pulls/${number}/commits?per_page=100&page=${page}`,
      ],
      repo,
    );
    if (!Array.isArray(commits)) throw new Error("the commit read returned no list");
    if (commits.length === 0) break;
    count += commits.length;
    for (const item of commits) {
      const message = item?.commit?.message;
      if (typeof message !== "string") continue;
      for (const match of message.matchAll(CLOSING_KEYWORD)) {
        closed.add(Number(match[1]));
      }
    }
    if (commits.length < 100) break;
  }
  return { referenced, closed, unreadable, incomplete: count >= 250 };
}

/**
 * The issue numbers that one pull request closes, from its own closing references, body, base
 * branch, and commit messages. A reply without a closing reference list is unreadable and throws.
 * @returns {Promise<{ referenced: Set<number>, closed: Set<number>, unreadable: Set<number>, incomplete: boolean }>}
 */
export async function readPullRequestClosingNumbers({ gh, repo, number, repository }) {
  const view = await readGhJson(
    gh,
    ["pr", "view", String(number), "--json", "number,closingIssuesReferences,body,baseRefName"],
    repo,
  );
  if (!isJsonObject(view) || typeof view.baseRefName !== "string") {
    throw new Error("the pull request read named no base branch");
  }
  if (typeof view.body !== "string") throw new Error("the pull request read named no body");
  if (!Array.isArray(view.closingIssuesReferences)) {
    throw new Error("the pull request read named no closing reference list");
  }
  return await readPullRequestClosures({
    gh,
    repo,
    number,
    references: view.closingIssuesReferences,
    body: view.body,
    baseRefName: view.baseRefName,
    repository,
  });
}

/**
 * Reads every open pull request and the issues its body or commit messages close. Throws when a
 * batch-wide read fails. `incompletePr` names a pull request whose commit read reached the API's
 * 250-commit page. The caller decides whether the queue pauses (ADR 0106, ADR 0200, ADR 0418).
 * `repository` is the cached name and default branch, read when it is null and returned for the
 * next call.
 * @returns {Promise<{ closed: Set<number>, sources: Map<number, { number: number, headRefName: string | null }[]>, incompletePr: number | null, repository: { nameWithOwner: string, defaultBranch: string } | null }>}
 */
export async function readOpenPrClosures({ gh, repo, repository = null }) {
  const list = await readGhJson(
    gh,
    [
      "pr",
      "list",
      "--state",
      "open",
      "--json",
      "number,closingIssuesReferences,headRefName,baseRefName,body",
      "--limit",
      "1000",
    ],
    repo,
  );
  if (!Array.isArray(list)) throw new Error("gh pr list returned no list");
  const closed = new Set();
  const sources = new Map();
  const addSource = (issueNumber, entry) => {
    const listForIssue = sources.get(issueNumber) ?? [];
    if (!listForIssue.some((source) => source.number === entry.number)) {
      listForIssue.push({ number: entry.number, headRefName: entry.headRefName ?? null });
      sources.set(issueNumber, listForIssue);
    }
  };
  for (const entry of list) {
    if (!isJsonObject(entry) || !Number.isInteger(entry.number)) {
      throw new Error("gh pr list returned a malformed entry");
    }
    if (typeof entry.baseRefName !== "string") {
      throw new Error("gh pr list returned a malformed base branch");
    }
    if (typeof entry.body !== "string") {
      throw new Error("gh pr list returned a malformed body");
    }
    if (
      entry.closingIssuesReferences !== undefined &&
      !Array.isArray(entry.closingIssuesReferences)
    ) {
      throw new Error("gh pr list returned malformed closing references");
    }
  }
  if (list.length === 0) return { closed, incompletePr: null, sources, repository };

  const cached = repository ?? (await readRepositoryIdentity({ gh, repo }));
  let incompletePr = null;
  for (const entry of list) {
    const closures = await readPullRequestClosures({
      gh,
      repo,
      number: entry.number,
      references: entry.closingIssuesReferences,
      body: entry.body,
      baseRefName: entry.baseRefName,
      repository: cached,
    });
    // Eligibility excludes a closing reference's issue by number, except a reference whose readable
    // identity names another repository (ADR 0179).
    for (const reference of entry.closingIssuesReferences ?? []) {
      if (!Number.isInteger(reference?.number)) continue;
      if (referenceNamesOtherRepository(reference, cached)) continue;
      closed.add(reference.number);
      addSource(reference.number, entry);
    }
    for (const issueNumber of closures.closed) {
      closed.add(issueNumber);
      addSource(issueNumber, entry);
    }
    if (closures.incomplete) {
      incompletePr = entry.number;
      break;
    }
  }
  return { closed, incompletePr, sources, repository: cached };
}

/**
 * Applies the eligibility checks of decision 6 in order for one issue. `claim` is the result of
 * `readClaim`. `openPrClosures` is the result of `readOpenPrClosures`, or null while that read is
 * not needed.
 * @returns {Promise<{ ok: true, title?: string } | { ok: false, reason: string, evidence: string }>}
 */
export async function checkEligibility({
  issue,
  gh,
  repo,
  batchId = null,
  claim,
  openPrClosures,
  ownPr = null,
  ownBranch = null,
  requireSpecification = false,
}) {
  const probe = await probePullRequest(gh, issue, repo);
  const refused = probeRefusal(probe, issue);
  if (refused) return refused;
  let issueView;
  try {
    issueView = await readGhJson(
      gh,
      ["issue", "view", String(issue), "--json", "state,blockedBy,body,title"],
      repo,
    );
  } catch (err) {
    return unverified(err.message);
  }
  if (!isJsonObject(issueView) || typeof issueView.state !== "string") {
    return unverified("the state reply named no state");
  }
  if (!isOpen(issueView.state)) {
    return { ok: false, reason: "closed", evidence: `the issue state is ${issueView.state}` };
  }

  const nodes = blockedNumbers(issueView.blockedBy);
  if (nodes === null) return unverified("the blockedBy reply is unreadable");
  const open = nodes
    .filter((node) => isJsonObject(node) && isOpen(node.state))
    .map((node) => node.number)
    .filter(Number.isInteger);
  if (open.length > 0) {
    return {
      ok: false,
      reason: "blocked",
      evidence: `open blocking issues: ${open.join(", ")}`,
      blocking: open,
    };
  }

  if (claim?.exists && claim.held && claim.record?.batchId !== batchId) {
    return {
      ok: false,
      reason: "claimed",
      evidence: `claimed by batch ${claim.record?.batchId ?? "unknown"}`,
    };
  }

  if (openPrClosures === null || openPrClosures === undefined) {
    return unverified("the open pull request read did not run");
  }
  if (openPrClosures.incompletePr !== null) {
    return {
      ok: false,
      reason: "eligibility-unverified",
      evidence: `pull request ${openPrClosures.incompletePr} returned a 250-commit page`,
    };
  }
  if (openPrClosures.closed.has(issue)) {
    const sources = openPrClosures.sources?.get(issue) ?? [];
    const isOwn = (source) =>
      (ownPr !== null && source.number === ownPr) ||
      (ownBranch !== null && source.headRefName === ownBranch);
    if (!(sources.length > 0 && sources.every(isOwn))) {
      const others = sources.filter((source) => !isOwn(source)).map((source) => source.number);
      const named =
        others.length > 0
          ? `pull request${others.length === 1 ? "" : "s"} ${others.join(", ")}`
          : "an unrecorded pull request";
      return {
        ok: false,
        reason: "closed-by-open-pr",
        evidence: `${named} ${others.length > 1 ? "close" : "closes"} it`,
      };
    }
  }

  if (!requireSpecification) return { ok: true, title: issueView.title };

  if (typeof issueView.body !== "string") {
    return unverified("the body reply named no body");
  }
  if (!hasStructuralMinimum(issueView.body)) {
    return {
      ok: false,
      reason: "not-specified",
      evidence: "no acceptance list, or no problem and no scope heading",
    };
  }
  return { ok: true, title: issueView.title };
}

function claimSkip(claim, batchId) {
  if (claim?.exists && claim.held && claim.record?.batchId !== batchId) {
    return {
      ok: false,
      reason: "claimed",
      evidence: `claimed by batch ${claim.record?.batchId ?? "unknown"}`,
    };
  }
  return null;
}

/**
 * The start-time refusal of one item, before any batch store exists. A pull request gets its full
 * eligibility check; an issue gets only the pull request-number probe, so its normal launch-time
 * eligibility and waiting behavior stay unchanged. A task has no start-time refusal.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string, evidence: string }>}
 */
export async function preflightItemEligibility({ item, gh, repo, batchId = null }) {
  if (item.kind === "pr") {
    return checkItemEligibility({ item, gh, repo, batchId, claim: { exists: false } });
  }
  if (item.kind !== "issue") return { ok: true };
  const probe = await probePullRequest(gh, item.number, repo);
  return probeRefusal(probe, item.number) ?? { ok: true };
}

/**
 * Applies the eligibility checks of one item kind. An issue keeps its checks, a pull request
 * checks its state and frozen head, and a free-text task checks only its claim.
 * @returns {Promise<{ ok: true, title?: string } | { ok: false, reason: string, evidence: string }>}
 */
export async function checkItemEligibility(options) {
  const { item, gh, repo, batchId = null, claim } = options;
  if (item.kind === "issue") {
    return checkEligibility({
      ...options,
      issue: item.number,
      requireSpecification: options.requireSpecification === true,
    });
  }
  if (item.kind === "task") {
    return claimSkip(claim, batchId) ?? { ok: true };
  }
  if (typeof item.head !== "string" || item.head.trim() === "") {
    return {
      ok: false,
      reason: "pr-head-unfrozen",
      evidence: "the pull request head was not frozen at start",
    };
  }
  let view;
  try {
    view = await readGhJson(
      gh,
      [
        "pr",
        "view",
        String(item.number),
        "--json",
        "state,headRefOid,headRefName,isCrossRepository",
      ],
      repo,
    );
  } catch (err) {
    return unverified(err.message);
  }
  if (!isJsonObject(view) || typeof view.state !== "string") {
    return unverified("the pull request reply named no state");
  }
  if (!isOpen(view.state)) {
    return {
      ok: false,
      reason: "pr-closed",
      evidence: `the pull request state is ${view.state}`,
    };
  }
  if (view.isCrossRepository === true && item.mode !== "review-only") {
    return {
      ok: false,
      reason: "pr-head-foreign",
      evidence: `the head of pull request ${item.number} is in another repository`,
    };
  }
  const claimed = claimSkip(claim, batchId);
  if (claimed !== null) return claimed;
  if (
    options.allowMovedHead !== true &&
    typeof item.head === "string" &&
    view.headRefOid !== item.head
  ) {
    return {
      ok: false,
      reason: "pr-head-moved",
      evidence: `the frozen head is ${item.head}, the current head is ${view.headRefOid}`,
    };
  }
  return { ok: true };
}
