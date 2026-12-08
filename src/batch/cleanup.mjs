// Cleanup of one batch loop (ADR 0106 decision 13, ADR 0210). Only a pushed success is removed,
// and only while every identity, branch, cleanliness, claim, and work-tree-lock check passes. A
// head that is an ancestor of the current `origin/<base>` tip also proves the push. An open
// pull request proves it only on the remote-base-read-failure path; every readable-base path
// keeps the earlier behavior and reasons exactly.
import { canonicalPath, isInside } from "../lib/canonical-path.mjs";
import { redactAndClean } from "../lib/redact.mjs";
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
} from "./git.mjs";
import { readGhJson } from "./gh-read.mjs";
import { readClaim, releaseClaim } from "./store.mjs";

const keep = (reason) => ({ removed: false, reason });

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const QUOTED_SCHEME_URL = /'[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const SCHEME_URL = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"]+/g;
const SCP_URL = /[^\s'"]+@[^\s'"]+:[^\s'"]+/g;
const QUOTE_END = ":;,.)";
const QUOTE_FAIL = /[@/?#=']/;

/**
 * The first apostrophe after `from` that closes a quoted URL: it ends the text, or is followed by
 * whitespace, or by one of :;,.) that is itself followed by the end of the text or whitespace. A
 * candidate whose token still holds a URL or quote character is rejected, so the closed span cannot
 * leave a credential visible. Returns -1 when no apostrophe is accepted.
 */
function closingQuote(text, from) {
  for (let index = from; index < text.length; index++) {
    if (text[index] !== "'") continue;
    const next = text[index + 1];
    if (!(next === undefined || /\s/.test(next))) {
      if (!QUOTE_END.includes(next)) continue;
      const after = text[index + 2];
      if (!(after === undefined || /\s/.test(after))) continue;
    }
    let rest = index + 1;
    while (rest < text.length && !/\s/.test(text[rest])) rest++;
    if (QUOTE_FAIL.test(text.slice(index + 1, rest))) continue;
    return index;
  }
  return -1;
}

/**
 * Replaces every URL-like token, so a credential in a remote URL never reaches a reason. A quoted
 * scheme URL closes at the first apostrophe followed by the end of the text or whitespace, or by one
 * of :;,.) that is itself followed by the end of the text or whitespace; any other apostrophe stays
 * inside the URL path, so a URL that holds `.git` or a credential fragment is masked whole. Each of
 * several quoted URLs is masked on its own. A candidate that would leave a URL or quote character in
 * its token is rejected, and a URL with no accepted apostrophe keeps the earlier masking through the
 * last apostrophe or the scheme token.
 */
function maskRemoteUrls(line) {
  let text = "";
  let position = 0;
  const quoted = new RegExp(QUOTED_SCHEME_URL.source, "g");
  let match;
  while ((match = quoted.exec(line)) !== null) {
    const schemeStart = match.index + 1;
    let close = closingQuote(line, schemeStart);
    if (close === -1) {
      close = line.lastIndexOf("'");
      if (close <= schemeStart) continue;
    }
    text += `${line.slice(position, schemeStart)}<remote>`;
    position = close;
    quoted.lastIndex = close;
  }
  text += line.slice(position);
  return text.replace(SCHEME_URL, "<remote>").replace(SCP_URL, "<remote>");
}

/** The first non-empty stderr line of a failed Git read, or its exit status, masked and redacted. */
function gitReadError(result) {
  const line = result.stderr.split(/\r?\n/).find((entry) => entry.trim() !== "");
  const text = line === undefined ? `exit status ${result.exitCode}` : maskRemoteUrls(line);
  return redactAndClean(text);
}

/**
 * The current `origin/<base>` tip commit, read from the remote rather than a cached tracking ref.
 * The tip object is fetched by ref name when it is missing. Reports the failed read as `error`,
 * with `tip` null, so a caller can name it apart from unpushed work.
 * @returns {Promise<{ tip: string | null, error: string | null }>}
 */
async function remoteBaseTip(repo, base) {
  const listed = await git(["ls-remote", "--exit-code", "origin", `refs/heads/${base}`], repo);
  const tip = listed.stdout.split(/\s+/)[0] ?? "";
  if (listed.exitCode !== 0 || !COMMIT_SHA.test(tip)) {
    return { tip: null, error: gitReadError(listed) };
  }
  let checked = await git(["cat-file", "-e", `${tip}^{commit}`], repo);
  if (checked.exitCode !== 0) {
    const fetched = await git(["fetch", "origin", `refs/heads/${base}`], repo);
    if (fetched.exitCode !== 0) return { tip: null, error: gitReadError(fetched) };
    checked = await git(["cat-file", "-e", `${tip}^{commit}`], repo);
  }
  if (checked.exitCode !== 0) return { tip: null, error: gitReadError(checked) };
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
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function cleanupLoop({ manifest, loop, runsRoot, gh = null }) {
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

  const reads = await readWorkTreeGitState(workTree.path);
  const branch = reads.branch;
  if (branch.exitCode !== 0 || branch.stdout !== workTree.branch) {
    return keep("the recorded branch is not checked out");
  }
  const status = reads.status;
  if (status.exitCode !== 0 || status.stdout !== "") {
    return keep("the work tree is not clean");
  }
  const head = reads.head.stdout;

  const claim = await readClaim(runsRoot, manifest.repoKey, loop.issue);
  if (claim.exists) {
    if (!claim.parsed) return keep("the issue claim is held by an unreadable record");
    if (claim.record.batchId !== manifest.id)
      return keep("the issue claim belongs to another batch");
    if (claim.live && claim.record.pid !== process.pid) {
      return keep("the issue claim is held by a live process");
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
  });
  if (!removed.removed) return keep(removed.reason ?? "the removal failed");
  await releaseClaim(runsRoot, manifest.repoKey, loop.issue, { batchId: manifest.id });
  return { removed: true, reason: null };
}
