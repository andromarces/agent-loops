// Cleanup of one batch loop (ADR 0106 decision 13, ADR 0210). Only a pushed success is removed,
// and only while every identity, branch, cleanliness, claim, and work-tree-lock check passes. A
// head that is an ancestor of the current `origin/<base>` tip also proves the push. An open
// pull request proves it only on the remote-base-read-failure path; every readable-base path
// keeps the earlier behavior and reasons exactly.
import { canonicalPath, isInside } from "../lib/canonical-path.mjs";
import { workTreeReadFailure } from "../lib/git-read.mjs";
import { redactAndClean, stripControl } from "../lib/redact.mjs";
import {
  commitsAhead,
  findRegisteredWorkTrees,
  identityEqual,
  fetchRemoteBranch,
  git,
  isAncestor,
  pathIdentity,
  readWorkTreeGitState,
  removeWorkTree,
  isFailedRead,
  isUnbornHeadRead,
  WORK_TREE_READ_ARGS,
} from "./git.mjs";
import { readGhJson } from "./gh-read.mjs";
import { itemKind } from "./items.mjs";
import { batchPaths, readClaim, removeClaimText } from "./store.mjs";

const keep = (reason) => ({ removed: false, reason });

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const QUOTED_SCHEME_URL = /'[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const SCHEME_URL = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"]+/g;
const SCP_URL = /[^\s'"]+@[^\s'"]+:[^\s'"]+/g;
const QUOTE_END = ":;,.)";
const GAP_TEXT = /^[A-Za-z0-9\s,.;:()-]*$/;

/** The index just after the unquoted scheme token that starts at `from`. */
function tokenEnd(line, from) {
  let index = from;
  while (index < line.length && !/[\s'"]/.test(line[index])) index++;
  return index;
}

/**
 * The first early closing apostrophe of the quoted URL that starts at `from`, before `limit`, or
 * -1. The span from `from` to the apostrophe must hold no query, fragment, or whitespace
 * character, the apostrophe must end the text, or be followed by whitespace, or by one of :;,.)
 * followed by whitespace, and the text from the gap start to `limit` must be plain gap text.
 */
function earlyClose(line, from, limit) {
  for (let index = from; index < limit; index++) {
    if (line[index] !== "'") continue;
    if (/[?#&=%\s]/.test(line.slice(from, index))) continue;
    const next = line[index + 1];
    let gapStart;
    if (next === undefined || /\s/.test(next)) {
      gapStart = index + 1;
    } else if (QUOTE_END.includes(next) && /\s/.test(line[index + 2] ?? "")) {
      gapStart = index + 2;
    } else {
      continue;
    }
    if (GAP_TEXT.test(line.slice(gapStart, limit))) return index;
  }
  return -1;
}

/**
 * The [start, end) spans that the quoted-URL pass replaces. The last opener keeps the earlier
 * masking through the last apostrophe. An opener before a later opener closes early only when its
 * span is query-free and fragment-free and the gap to that opener is plain text; otherwise it
 * merges into the next URL's span.
 */
function quotedSpans(line) {
  const openers = [...line.matchAll(new RegExp(QUOTED_SCHEME_URL.source, "g"))].map((match) => ({
    quote: match.index,
    start: match.index + 1,
  }));
  const ends = openers.map(() => null);
  const tailEnd = openers.length === 0 ? 0 : tokenEnd(line, openers.at(-1).start);
  for (let index = openers.length - 1; index >= 0; index--) {
    const { start } = openers[index];
    if (index === openers.length - 1) {
      const last = line.lastIndexOf("'");
      ends[index] = last > start ? last : null;
      continue;
    }
    const close = earlyClose(line, start, openers[index + 1].quote);
    ends[index] = close !== -1 ? close : (ends[index + 1] ?? tailEnd);
  }
  const spans = [];
  let position = 0;
  for (let index = 0; index < openers.length; index++) {
    const end = ends[index];
    if (end === null || openers[index].start < position) continue;
    spans.push([openers[index].start, end]);
    position = end;
  }
  return spans;
}

/**
 * Replaces every URL-like token, so a credential in a remote URL never reaches a reason. The last
 * quoted URL on a line keeps the earlier masking through the last apostrophe, so a line with one
 * quoted URL matches the previous output. A quoted URL before a later quoted URL closes early only
 * when its span holds no query, fragment, or whitespace and the gap before that opener is plain
 * text; otherwise it merges into the next URL's span. A split is not a claim that every line holds
 * two URLs: it applies only to a query-free, fragment-free first URL followed by plain text and
 * another quoted URL. Each span becomes `<remote>`, then the unquoted scheme and scp passes run as
 * before.
 */
function maskRemoteUrls(line) {
  let text = "";
  let position = 0;
  for (const [start, end] of quotedSpans(line)) {
    text += `${line.slice(position, start)}<remote>`;
    position = end;
  }
  text += line.slice(position);
  return text.replace(SCHEME_URL, "<remote>").replace(SCP_URL, "<remote>");
}

// The first non-empty line of `text`, masked and then redacted, or null.
function maskedFirstLine(text) {
  const line = text.split(/\r?\n/).find((entry) => entry.trim() !== "");
  return line === undefined ? null : redactAndClean(maskRemoteUrls(line));
}

/**
 * `timed out` for a timed-out Git read. Otherwise the first non-empty stderr line of the failed
 * read, masked and redacted, or its exit status. A match can exist in the whole stderr while a cut or
 * a mask splits it. So the exit status replaces a line that changes when such a stderr is redacted
 * first. A canceled read is `canceled: <line>`, or `canceled` with exit 0 or no line to show.
 */
function gitReadError({ timedOut, isCanceled, exitCode, stderr }) {
  if (timedOut === true) return "timed out";
  const line = maskedFirstLine(stderr);
  if (isCanceled === true && (exitCode === 0 || line === null)) return "canceled";
  const whole = redactAndClean(stderr);
  // A stderr with no match keeps its line, also where a control character moves a line end.
  const split = whole !== stripControl(stderr) && maskedFirstLine(whole) !== line;
  if (split || line === null) {
    return isCanceled === true ? "canceled" : redactAndClean(`exit status ${exitCode}`);
  }
  return isCanceled === true ? `canceled: ${line}` : line;
}

/**
 * The current `origin/<base>` tip commit, read from the remote rather than a cached tracking ref.
 * The tip object is fetched by ref name when the first check does not confirm it. Reports the failed
 * read as `error`, with `tip` null, so a caller can name it apart from unpushed work.
 * @returns {Promise<{ tip: string | null, error: string | null }>}
 */
async function remoteBaseTip(repo, base) {
  const listed = await git(["ls-remote", "--exit-code", "origin", `refs/heads/${base}`], repo);
  const tip = listed.stdout.split(/\s+/)[0] ?? "";
  if (isFailedRead(listed) || !COMMIT_SHA.test(tip)) {
    return { tip: null, error: gitReadError(listed) };
  }
  let checked = await git(["cat-file", "-e", `${tip}^{commit}`], repo);
  if (isFailedRead(checked)) {
    const fetched = await git(["fetch", "origin", `refs/heads/${base}`], repo);
    if (isFailedRead(fetched)) return { tip: null, error: gitReadError(fetched) };
    checked = await git(["cat-file", "-e", `${tip}^{commit}`], repo);
  }
  if (isFailedRead(checked)) return { tip: null, error: gitReadError(checked) };
  return { tip, error: null };
}

async function prProof({ loop, repo, base, gh, head, allowOpen = false }) {
  const pr = loop.pr ?? loop.prUndeclared ?? null;
  if (pr === null) return keep("the loop has no pushed proof (unpushed)");
  let view;
  try {
    view = await readGhJson(
      gh,
      ["pr", "view", String(pr), "--json", "state,headRefOid,mergeCommit"],
      repo,
    );
  } catch (err) {
    const noReply =
      err?.kind === "empty" || (err?.kind === "status" && (err.reply?.stderr ?? "").trim() === "");
    return keep(`the pull request read failed: ${noReply ? "no reply" : (err?.message ?? err)}`);
  }
  if (allowOpen && view?.state === "OPEN") {
    if (typeof view.headRefOid !== "string" || !COMMIT_SHA.test(view.headRefOid)) {
      return keep(`pull request ${pr} has no head commit (unpushed)`);
    }
    if (view.headRefOid !== head) {
      return keep(`pull request ${pr} does not hold the local head (unpushed)`);
    }
    return { removed: true, reason: null };
  }
  if (view?.state !== "MERGED") return keep(`pull request ${pr} is not merged (unpushed)`);
  if (!(await isAncestor(head, view.headRefOid, repo))) {
    return keep("a local commit is not in the merged pull request (unpushed)");
  }
  const merge = view.mergeCommit?.oid;
  if (typeof merge !== "string" || !(await isAncestor(merge, `origin/${base}`, repo))) {
    return keep("the merge commit is not reachable from the base branch (unpushed)");
  }
  return { removed: true, reason: null };
}

/**
 * Removes one successful loop's work tree when its push, identity, claim, and lock proofs pass.
 * `runner` serves the branch, head, and status reads and the unborn confirmation.
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function cleanupLoop({ manifest, loop, runsRoot, gh = null, runner = git }) {
  if (loop.status !== "succeeded") return keep(`the loop is ${loop.status}`);
  const workTree = loop.workTree;
  if (!workTree?.path) return keep("the recorded work tree is missing");

  if (
    loop.branch !== workTree.branch ||
    (await canonicalPath(workTree.path)) !== workTree.canonicalPath
  ) {
    return keep("the work tree identity changed");
  }
  const root = await canonicalPath(manifest.workTreeRoot);
  if (!isInside(root, workTree.canonicalPath)) {
    return keep("the path is outside the batch work-tree root");
  }
  if (workTree.canonicalPath === (await canonicalPath(manifest.repo))) {
    return keep("the main work tree is never removed");
  }
  const identity = await pathIdentity(workTree.path);
  if (identity === null) return keep("the recorded work tree is missing");
  if (!identityEqual(identity, workTree)) {
    return keep("the work tree identity changed");
  }

  const found = await findRegisteredWorkTrees(manifest.repo, workTree.canonicalPath);
  if (found.reason !== null) return keep(found.reason);
  if (found.own.length !== 1) return keep("the path is not the registered work tree of this batch");
  if (found.own[0].locked) return keep("the work tree is locked by a live run");

  const reads = await readWorkTreeGitState(workTree.path, { runner });
  const branch = reads.branch;
  const failed = (key) =>
    keep(workTreeReadFailure(WORK_TREE_READ_ARGS[key], reads[key], { mask: maskRemoteUrls }));
  if (isFailedRead(branch)) {
    return (await isUnbornHeadRead(branch, workTree.path, { runner }))
      ? keep("the recorded branch is not checked out")
      : failed("branch");
  }
  if (branch.stdout !== workTree.branch) {
    return keep("the recorded branch is not checked out");
  }
  const status = reads.status;
  if (isFailedRead(status)) return failed("status");
  if (status.stdout !== "") {
    return keep("the work tree is not clean");
  }
  if (isFailedRead(reads.head)) return failed("head");
  const head = reads.head.stdout;

  const claim = await readClaim(runsRoot, manifest.repoKey, loop.issue);
  if (claim.exists) {
    const owned = `the ${itemKind(loop.issue)} claim`;
    if (!claim.parsed) return keep(`${owned} is held by an unreadable record`);
    if (claim.record.batchId !== manifest.id) return keep(`${owned} belongs to another batch`);
    if (claim.live && claim.record.pid !== process.pid) {
      return keep(`${owned} is held by a live process`);
    }
  }

  const remote = await fetchRemoteBranch(manifest.repo, workTree.branch);
  let pushed = false;
  if (remote !== null) {
    const ahead = await commitsAhead(remote, workTree.branch, workTree.path);
    pushed = (await isAncestor(head, remote, manifest.repo)) && ahead === 0;
  }
  let remoteError = null;
  if (!pushed) {
    const baseTip = await remoteBaseTip(manifest.repo, manifest.base);
    if (baseTip.error === null) {
      pushed = await isAncestor(head, baseTip.tip, manifest.repo);
    } else {
      remoteError = baseTip.error;
    }
  }
  if (!pushed) {
    if (remoteError === null) {
      if (gh === null) return keep("no pushed proof (unpushed)");
      const proof = await prProof({ loop, repo: manifest.repo, base: manifest.base, gh, head });
      if (!proof.removed) return proof;
    } else {
      if (gh === null) return keep(`the remote read failed: ${remoteError}`);
      const proof = await prProof({
        loop,
        repo: manifest.repo,
        base: manifest.base,
        gh,
        head,
        allowOpen: true,
      });
      if (!proof.removed) {
        const reason = proof.reason.replaceAll(" (unpushed)", "");
        return keep(`the remote read failed: ${remoteError}; ${reason}`);
      }
    }
  }

  const removed = await removeWorkTree(manifest.repo, workTree.path, {
    dev: workTree.dev,
    ino: workTree.ino,
    canonicalPath: workTree.canonicalPath,
  });
  if (!removed.removed) return keep(removed.reason ?? "the removal failed");
  // Only the claim record that passed the checks above is removed.
  if (claim.exists) {
    await removeClaimText(
      batchPaths(runsRoot).claim(manifest.repoKey, loop.issue),
      claim.text,
      loop.issue,
    );
  }
  return { removed: true, reason: null };
}
