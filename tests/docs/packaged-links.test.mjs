import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, normalize, relative, sep } from "node:path";
import { posix } from "node:path/posix";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { expect, test } from "vite-plus/test";

const root = fileURLToPath(new URL("../..", import.meta.url));

// npm ships these root files even when the `files` allowlist omits them.
const ALWAYS_SHIPPED = ["README.md", "package.json", "LICENSE", "LICENCE"];

const toPosix = (path) => path.split(sep).join("/");

/** Lists every file under `dir` as an absolute path. */
async function walk(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(absolute)));
    else if (entry.isFile()) found.push(absolute);
  }
  return found;
}

/**
 * Resolves the plain directory, file, and negation entries of a `files`
 * allowlist to the set of shipped paths. Returns repo-relative posix paths.
 */
async function shippedFiles(entries) {
  const included = entries.filter((entry) => !entry.startsWith("!"));
  const excluded = entries.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  const files = new Set();
  for (const entry of ALWAYS_SHIPPED) {
    const details = await stat(join(root, entry)).catch(() => undefined);
    if (details?.isFile()) files.add(entry);
  }
  for (const entry of included) {
    const absolute = join(root, entry);
    const details = await stat(absolute);
    if (details.isDirectory()) {
      for (const file of await walk(absolute)) files.add(toPosix(relative(root, file)));
    } else {
      files.add(toPosix(entry));
    }
  }
  for (const entry of excluded) {
    const prefix = entry.replace(/\/$/, "");
    for (const file of files) {
      if (file === prefix || file.startsWith(`${prefix}/`)) files.delete(file);
    }
  }
  return files;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** Removes block quote markers from a line. */
function stripQuotes(line) {
  let text = line;
  for (;;) {
    const match = /^ {0,3}>[ \t]?/.exec(text);
    if (!match) return text;
    text = text.slice(match[0].length);
  }
}

/** Returns a list item line without its marker, with the content indent. */
function listItem(line) {
  const match = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(line);
  if (!match) return { text: line, baseIndent: 0 };
  return {
    text: match[4],
    baseIndent: match[1].length + match[2].length + match[3].length,
  };
}

/** Returns a continuation line without quotes and the list content indent. */
function continuationLine(line, baseIndent) {
  if (line === undefined || line.trim() === "") return "";
  let text = stripQuotes(line);
  let spaces = 0;
  while (spaces < baseIndent && text[spaces] === " ") spaces += 1;
  return text.slice(spaces);
}

/** Returns the offset after up to three leading spaces. */
function indentOffset(text) {
  return /^ {0,3}/.exec(text)[0].length;
}

/** Returns the offset after whitespace. */
function spaceOffset(text) {
  return /^[ \t]*/.exec(text)[0].length;
}

function leadingSpaces(text) {
  return /^ */.exec(text)[0].length;
}

/** Returns true when `char` opens a title. */
function isTitleStart(char) {
  return char === '"' || char === "'" || char === "(";
}

/** Finds the first unescaped closing bracket and checks the colon after it. */
function labelEnd(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
    } else if (text[index] === "]") {
      return { end: index, definition: text[index + 1] === ":" };
    }
  }
  return undefined;
}

/** Resolves backslash escapes in a destination. */
function unescape(text) {
  return text.replace(/\\(.)/g, "$1");
}

/** Reads a bare or angle-bracket destination at `start`. */
function scanDestination(text, start) {
  if (text[start] === "<") {
    for (let index = start + 1; index < text.length; index += 1) {
      if (text[index] === "\\") {
        index += 1;
      } else if (text[index] === "<") {
        return undefined;
      } else if (text[index] === ">") {
        return { destination: unescape(text.slice(start + 1, index)), end: index + 1 };
      }
    }
    return undefined;
  }
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === " " || char === "\t") break;
    if (char === "(") depth += 1;
    if (char === ")") {
      if (depth === 0) return undefined;
      depth -= 1;
    }
    index += 1;
  }
  if (index === start || depth !== 0) return undefined;
  return { destination: unescape(text.slice(start, index)), end: index };
}

/** Reads a title that starts at `start`, across lines, and returns its end. */
function scanTitle(lines, lineIndex, lineText, start, baseIndent) {
  const open = lineText[start];
  if (!isTitleStart(open)) return undefined;
  const close = open === "(" ? ")" : open;
  let text = lineText;
  let index = lineIndex;
  let offset = start + 1;
  for (;;) {
    while (offset < text.length) {
      if (text[offset] === "\\") {
        offset += 2;
      } else if (text[offset] === close) {
        return text.slice(offset + 1).trim() === "" ? { nextIndex: index } : undefined;
      } else {
        offset += 1;
      }
    }
    const next = continuationLine(lines[index + 1], baseIndent);
    if (next.trim() === "") return undefined;
    index += 1;
    text = next;
    offset = 0;
  }
}

/** Returns true when `line` closes the fence opened by `marker`. */
function closesFence(line, marker) {
  const match = FENCE_CLOSE.exec(line);
  return Boolean(match && match[1][0] === marker[0] && match[1].length >= marker.length);
}

/** Reads one reference definition and returns its target and last line. */
function readDefinition(lines, index) {
  const first = listItem(stripQuotes(lines[index]));
  if (!/^ {0,3}\[/.test(first.text)) return undefined;

  let end = index;
  let labelText = first.text;
  let label = labelEnd(labelText);
  while (label === undefined) {
    const next = continuationLine(lines[end + 1], first.baseIndent);
    if (next.trim() === "") return undefined;
    end += 1;
    labelText += `\n${next}`;
    label = labelEnd(labelText);
  }
  if (!label.definition) return undefined;

  const rest = labelText.slice(label.end + 2);
  const offset = spaceOffset(rest);
  let destination;
  let destinationLine = end;
  let after;
  if (offset < rest.length) {
    const scanned = scanDestination(rest, offset);
    if (scanned === undefined) return undefined;
    destination = scanned.destination;
    after = rest.slice(scanned.end);
  } else {
    const next = continuationLine(lines[end + 1], first.baseIndent);
    if (next.trim() === "") return undefined;
    const nextOffset = indentOffset(next);
    const scanned = scanDestination(next, nextOffset);
    if (scanned === undefined) return undefined;
    end += 1;
    destinationLine = end;
    destination = scanned.destination;
    after = next.slice(scanned.end);
  }

  const trailingOffset = spaceOffset(after);
  if (trailingOffset < after.length) {
    const title = scanTitle(lines, destinationLine, after, trailingOffset, first.baseIndent);
    if (title === undefined) return undefined;
    end = title.nextIndex;
  } else {
    const next = continuationLine(lines[end + 1], first.baseIndent);
    if (next.trim() !== "") {
      const titleOffset = indentOffset(next);
      if (isTitleStart(next[titleOffset])) {
        const title = scanTitle(lines, end + 1, next, titleOffset, first.baseIndent);
        if (title !== undefined) end = title.nextIndex;
      }
    }
  }
  return { target: destination, endIndex: end };
}

/**
 * Calls `visit(line, index)` for every line outside a fenced code block.
 * A fence ends at its closing line, when a list fence is outdented, or when
 * a fence that opened in a block quote reaches a line with no `>` marker;
 * that line is then visited. A visit result is the last index to skip to.
 */
function eachOutsideFence(lines, visit) {
  let fence;
  let fenceIndent = 0;
  let fenceQuoted = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (fence) {
      const stripped = stripQuotes(lines[index]);
      const outdented =
        fenceIndent > 0 && stripped.trim() !== "" && leadingSpaces(stripped) < fenceIndent;
      const quoteEnded = fenceQuoted && !/^ {0,3}>/.test(lines[index]);
      if (!outdented && !quoteEnded) {
        if (closesFence(continuationLine(lines[index], fenceIndent), fence)) {
          fence = undefined;
          fenceIndent = 0;
          fenceQuoted = false;
        }
        continue;
      }
      fence = undefined;
      fenceIndent = 0;
      fenceQuoted = false;
    }
    const item = listItem(stripQuotes(lines[index]));
    const opening = FENCE_OPEN.exec(item.text);
    if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
      fence = opening[1];
      fenceIndent = item.baseIndent;
      fenceQuoted = /^ {0,3}>/.test(lines[index]);
      continue;
    }
    const skipTo = visit(lines[index], index);
    if (skipTo !== undefined) index = skipTo;
  }
}

/**
 * Returns the targets of reference-style link definitions in a Markdown text.
 * A definition allows up to three leading spaces, then `[label]:`, then a bare
 * or angle-bracket destination. A destination or title can sit on the next
 * line. Four-space indents and fenced code blocks are not definitions. A fence
 * that opens in a list item also ends when the list item ends.
 */
function definitionTargets(text) {
  const targets = [];
  const lines = text.split(/\r?\n/);
  eachOutsideFence(lines, (_line, index) => {
    const definition = readDefinition(lines, index);
    if (definition === undefined) return undefined;
    targets.push(definition.target);
    return definition.endIndex;
  });
  return targets;
}

/** Returns the inline link and reference definition targets of a Markdown text. */
function linkTargets(text) {
  const targets = [];
  const pattern = /!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g;
  let match;
  while ((match = pattern.exec(text))) targets.push(match[1].replace(/^<|>$/g, ""));
  targets.push(...definitionTargets(text));
  return targets;
}

/** Resolves a link path against its source file, as a repo-relative posix path. */
function resolveLinkPath(path, pathOnly) {
  return toPosix(normalize(join(dirname(path), pathOnly)));
}

/** Removes inline markup from a heading, keeping link and emphasis text. */
function stripInlineMarkup(chunk) {
  return chunk
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/\*\*/g, "")
    .replace(/\*/g, "")
    .replace(/~~/g, "")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(.+?)_(?![\p{L}\p{N}_])/gu, "$1");
}

/**
 * Returns the plain text of a heading. Escaped punctuation and code spans
 * become placeholders first, so markup removal cannot touch their literal
 * text; the placeholders are restored after links, emphasis, and tags go.
 */
function headingPlainText(raw) {
  const literals = [];
  const protect = (literal) => {
    literals.push(literal);
    return `\uE000${literals.length - 1}\uE001`;
  };
  let text = raw
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, (_match, char) => protect(char))
    .replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks, inner) => {
      const content = inner.replace(/\n/g, " ");
      const padded = content.startsWith(" ") && content.endsWith(" ") && content.trim() !== "";
      return protect(padded ? content.slice(1, -1) : content);
    });
  text = stripInlineMarkup(text);
  while (/\uE000\d+\uE001/.test(text)) {
    text = text.replace(/\uE000(\d+)\uE001/g, (_match, at) => literals[Number(at)]);
  }
  return text;
}

/** Returns the GitHub anchor of one heading text. */
function headingAnchor(raw) {
  return headingPlainText(raw)
    .toLowerCase()
    .replace(/\t/g, " ")
    .replace(/[^\p{L}\p{N}_\- ]/gu, "")
    .replace(/ /g, "-");
}

/**
 * Returns the anchors of every heading in a Markdown text. Headings inside
 * fenced code blocks and inside a front matter block give no anchor. A front
 * matter block starts with a `---` line on line 1, ends at the next `---`
 * line, and holds a YAML key line as its first line that is neither blank nor
 * a `#` comment; with no closing line or no such key line, the leading `---`
 * is a thematic break. The block is removed before the fence walk, so a fence
 * marker inside a YAML value cannot hide the first heading after it.
 */
function headingAnchors(text) {
  const anchors = new Set();
  const counts = new Map();
  const lines = text.split(/\r?\n/);
  let body = lines;
  if (/^---[ \t]*$/.test(lines[0])) {
    const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
    const firstContent =
      end === -1
        ? undefined
        : lines.slice(1, end).find((line) => line.trim() !== "" && !/^\s*#/.test(line));
    if (firstContent !== undefined && /^[A-Za-z_][\w-]*:(?:\s|$)/.test(firstContent)) {
      body = lines.slice(end + 1);
    }
  }
  eachOutsideFence(body, (line) => {
    const match = /^ {0,3}#{1,6}(?:[ \t]+(.*))?$/.exec(stripQuotes(line));
    if (!match) return undefined;
    const raw = (match[1] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    const base = headingAnchor(raw);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
    return undefined;
  });
  return anchors;
}

/**
 * Returns one message per relative anchor link in `documents` whose target
 * Markdown file holds no matching heading. Absolute URLs, non-Markdown
 * targets, and targets outside the document set pass.
 */
function findStaleAnchors(documents) {
  const anchorsByPath = new Map();
  for (const { path, text } of documents) {
    const resolvedPath = toPosix(normalize(path));
    if (resolvedPath.toLowerCase().endsWith(".md")) {
      anchorsByPath.set(resolvedPath, headingAnchors(text));
    }
  }
  const problems = [];
  for (const { path, text } of documents) {
    for (const target of linkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const hash = target.indexOf("#");
      if (hash === -1) continue;
      const anchor = target.slice(hash + 1);
      if (!anchor) continue;
      const pathOnly = target.slice(0, hash).split("?")[0];
      const resolved = pathOnly ? resolveLinkPath(path, pathOnly) : toPosix(normalize(path));
      const anchors = anchorsByPath.get(resolved);
      if (!anchors) continue;
      let decoded = anchor;
      try {
        decoded = decodeURIComponent(anchor);
      } catch {
        decoded = anchor;
      }
      if (!anchors.has(decoded)) {
        problems.push(`${path}: ${target} does not match a heading in ${resolved}`);
      }
    }
  }
  return problems;
}

/**
 * Returns one message per relative link in `documents` whose target is not in
 * `shipped`. Absolute URLs and same-file anchors pass.
 */
function findUnshippedLinks(documents, shipped) {
  const problems = [];
  for (const { path, text } of documents) {
    for (const target of linkTargets(text)) {
      if (target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const pathOnly = target.split("#")[0].split("?")[0];
      if (!pathOnly) continue;
      const resolved = resolveLinkPath(path, pathOnly);
      if (resolved === ".." || resolved.startsWith("../")) {
        problems.push(`${path}: ${target} leaves the package`);
      } else if (!shipped.has(resolved)) {
        problems.push(`${path}: ${target} is not shipped (${resolved})`);
      }
    }
  }
  return problems;
}

/** Blanks the contents of inline code spans in one block to same-length spaces. */
function maskInlineCodeSpanContents(block) {
  const runs = [...block.matchAll(/`+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    length: match[0].length,
  }));
  let masked = "";
  let position = 0;
  let runIndex = 0;
  while (runIndex < runs.length) {
    const opening = runs[runIndex];
    const closingIndex = runs.findIndex(
      (run, index) => index > runIndex && run.length === opening.length,
    );
    if (closingIndex === -1) {
      runIndex += 1;
      continue;
    }
    const closing = runs[closingIndex];
    masked += block.slice(position, opening.end);
    masked += block.slice(opening.end, closing.start).replace(/[^\r\n]/g, " ");
    position = closing.start;
    runIndex = closingIndex + 1;
  }
  return masked + block.slice(position);
}

/**
 * Returns `text` for the tracked-link check with code examples masked:
 * fenced blocks are dropped (with a blank-line separator) and the contents
 * of inline code spans are blanked to spaces of the same length. A span
 * closes at the next run of exactly the same number of backticks in the
 * same blank-line-separated block; a run with no such closing run is
 * literal text. Link labels keep their brackets, so a label code span
 * stays a link.
 */
function maskCodeExamples(text) {
  const outside = [];
  let lastIndex = -2;
  eachOutsideFence(text.split(/\r?\n/), (line, index) => {
    if (index > lastIndex + 1) outside.push("");
    outside.push(line);
    lastIndex = index;
    return undefined;
  });
  const blocks = [];
  let block = [];
  for (const line of outside) {
    if (line.trim() === "") {
      if (block.length > 0) blocks.push(block.join("\n"));
      block = [];
    } else {
      block.push(line);
    }
  }
  if (block.length > 0) blocks.push(block.join("\n"));
  return blocks.map(maskInlineCodeSpanContents).join("\n\n");
}

/**
 * Returns one message per relative link in `documents` whose target is not
 * a tracked file in `tracked` and not a directory that holds a tracked file.
 * A target with a trailing slash matches only such a directory. Absolute
 * URLs, protocol-relative targets, and same-file anchors pass. Matching is
 * exact-case; a URL-encoded path is decoded first and resolved with POSIX
 * path rules on every platform, so an encoded backslash is an ordinary
 * character. A malformed percent sequence fails.
 */
function findMissingLinkTargets(documents, tracked) {
  const existing = new Set([...tracked].map((path) => toPosix(normalize(path))));
  const directories = new Set();
  if (existing.size > 0) directories.add(".");
  for (const file of existing) {
    const parts = file.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"));
    }
  }
  const problems = [];
  for (const { path, text } of documents) {
    for (const target of linkTargets(maskCodeExamples(text))) {
      if (
        /^[a-z][a-z0-9+.-]*:/i.test(target) ||
        target.startsWith("//") ||
        target.startsWith("#")
      ) {
        continue;
      }
      const pathOnly = target.split("#")[0].split("?")[0];
      if (!pathOnly) continue;
      let decoded = pathOnly;
      let malformed = false;
      try {
        decoded = decodeURIComponent(pathOnly);
      } catch {
        malformed = true;
      }
      const resolved =
        posix
          .normalize(posix.join(posix.dirname(toPosix(normalize(path))), decoded))
          .replace(/\/+$/, "") || ".";
      const exists =
        !malformed &&
        (decoded.endsWith("/")
          ? directories.has(resolved)
          : existing.has(resolved) || directories.has(resolved));
      if (!exists) {
        problems.push(`${path}: ${target} does not exist (${resolved})`);
      }
    }
  }
  return problems;
}

let trackedListing;

/**
 * Lists the tracked files once and reads each tracked Markdown file once,
 * shared by the repository-wide link checks.
 */
function trackedListingAndDocuments() {
  trackedListing ??= (async () => {
    const { stdout } = await execa("git", ["ls-files", "-z"], { cwd: root });
    const paths = stdout.split("\0").filter(Boolean);
    const markdownPaths = paths.filter((path) => path.endsWith(".md"));
    const documents = await Promise.all(
      markdownPaths.map(async (path) => ({ path, text: await readFile(join(root, path), "utf8") })),
    );
    return { paths, documents };
  })();
  return trackedListing;
}

// Requirement: no shipped Markdown file links to a path outside the package.
// Usefulness: verifies every relative link resolves to a shipped file, so a
// shipped file cannot break with a link such as ../../adr/. No other check reads
// the links of the shipped Markdown files against the `files` allowlist.
test("every relative link in a shipped Markdown file resolves to a shipped file", async () => {
  const { files = [] } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const shipped = await shippedFiles(files);
  const paths = [...shipped].filter((path) => path.endsWith(".md"));
  const documents = await Promise.all(
    paths.map(async (path) => ({ path, text: await readFile(join(root, path), "utf8") })),
  );
  const problems = findUnshippedLinks(documents, shipped);
  expect(problems, `Unshipped links in shipped Markdown files:\n${problems.join("\n")}`).toEqual(
    [],
  );
});

// Requirement: the link check fails on a link that the package does not ship.
// Usefulness: covers the detector itself on a known-bad document, so a broken
// matcher cannot make the real-file test pass. The passing cases are the forms
// the shipped files use: an absolute URL, a same-file anchor, and a shipped sibling.
test("the link check flags a relative target that the package does not ship", () => {
  const shipped = new Set(["docs/a.md", "docs/b.md", "README.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[ADR](../../adr/0001-hybrid-orchestrator-runtime.md)",
        "[site](https://example.com/x.md)",
        "[here](#section)",
        "[readme](../README.md)",
        "[sibling](b.md#part)",
        "[missing](c.md)",
      ].join("\n"),
    },
    { path: "README.md", text: "[ADR](adr/0001-hybrid-orchestrator-runtime.md)" },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([
    "docs/a.md: ../../adr/0001-hybrid-orchestrator-runtime.md leaves the package",
    "docs/a.md: c.md is not shipped (docs/c.md)",
    "README.md: adr/0001-hybrid-orchestrator-runtime.md is not shipped (adr/0001-hybrid-orchestrator-runtime.md)",
  ]);
});

// Requirement: a reference definition to an unshipped path fails the link check.
// Usefulness: covers the definition reader on a known-bad document, so a missing
// reader cannot let a broken packaged link pass. Every supported form must fail
// here when the reader breaks.
test("the link check flags a reference definition that the package does not ship", () => {
  const shipped = new Set(["docs/a.md", "docs/b.md", "README.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[adr]: ../../adr/0001-hybrid-orchestrator-runtime.md",
        "[missing]: c.md",
        '[double]: missing-double.md "Double"',
        "[single]: missing-single.md 'Single'",
        "[paren]: missing-paren.md (Paren)",
        '[escaped]: missing-escaped.md "A \\"quoted\\" title"',
        "[wrapped]:",
        "  missing-wrapped.md",
        '  "Wrapped"',
        '[multi-double]: missing-multi-double.md "A title',
        'continued on the next line"',
        "[multi-single]: missing-multi-single.md 'A title",
        "continued on the next line'",
        "[multi-paren]: missing-multi-paren.md (A title",
        "continued on the next line)",
        "[multi",
        "line]: missing-multi-label.md",
        "[balanced]: missing-balanced(1).md",
        "[escaped-parens]: missing-escaped\\(1\\).md",
        "[angle]: <missing file.md>",
        "> [quote]: missing-quote.md",
        "- [list]: missing-list.md",
        "- [list-indent]:",
        "  missing-list-indent.md",
        "[unterminated]: missing-unterminated.md",
        '"unclosed title',
        "",
        "[blank-title]: missing-blank-title.md",
        '"A title',
        "",
        "[after-blank]: missing-after-blank.md",
        'closes here"',
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([
    "docs/a.md: ../../adr/0001-hybrid-orchestrator-runtime.md leaves the package",
    "docs/a.md: c.md is not shipped (docs/c.md)",
    "docs/a.md: missing-double.md is not shipped (docs/missing-double.md)",
    "docs/a.md: missing-single.md is not shipped (docs/missing-single.md)",
    "docs/a.md: missing-paren.md is not shipped (docs/missing-paren.md)",
    "docs/a.md: missing-escaped.md is not shipped (docs/missing-escaped.md)",
    "docs/a.md: missing-wrapped.md is not shipped (docs/missing-wrapped.md)",
    "docs/a.md: missing-multi-double.md is not shipped (docs/missing-multi-double.md)",
    "docs/a.md: missing-multi-single.md is not shipped (docs/missing-multi-single.md)",
    "docs/a.md: missing-multi-paren.md is not shipped (docs/missing-multi-paren.md)",
    "docs/a.md: missing-multi-label.md is not shipped (docs/missing-multi-label.md)",
    "docs/a.md: missing-balanced(1).md is not shipped (docs/missing-balanced(1).md)",
    "docs/a.md: missing-escaped(1).md is not shipped (docs/missing-escaped(1).md)",
    "docs/a.md: missing file.md is not shipped (docs/missing file.md)",
    "docs/a.md: missing-quote.md is not shipped (docs/missing-quote.md)",
    "docs/a.md: missing-list.md is not shipped (docs/missing-list.md)",
    "docs/a.md: missing-list-indent.md is not shipped (docs/missing-list-indent.md)",
    "docs/a.md: missing-unterminated.md is not shipped (docs/missing-unterminated.md)",
    "docs/a.md: missing-blank-title.md is not shipped (docs/missing-blank-title.md)",
    "docs/a.md: missing-after-blank.md is not shipped (docs/missing-after-blank.md)",
  ]);
});

// Requirement: a reference definition to an absolute URL or a shipped path passes.
// Usefulness: verifies the definition reader accepts every valid form, so the
// check does not report a link that the package ships. Each title form and a
// wrapped destination must pass here.
test("the link check passes reference definitions to an absolute URL and a shipped path", () => {
  const shipped = new Set(["docs/a.md", "docs/b.md", "README.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        '[site]: https://example.com/x.md "Site"',
        "[readme]: <../README.md>",
        "[sibling]: b.md 'Sibling'",
        "[here]: #section",
        "[part]: b.md#part (Part)",
        '[double]: b.md "Double"',
        "[single]: b.md 'Single'",
        "[paren]: b.md (Paren)",
        '[escaped]: b.md "A \\"quoted\\" title"',
        "[wrapped]:",
        "  b.md",
        '  "Wrapped"',
        '[multi-pass]: b.md "A title',
        'continued"',
        "> [quote-pass]: b.md",
        "- [list-pass]: b.md",
        "- [list-wrapped]:",
        "  b.md",
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([]);
});

// Requirement: a fence that opens after a list marker is a fenced code block.
// Usefulness: verifies the reader skips a sample definition inside a fence that
// follows a bullet or ordered list marker, so a shipped sample cannot fail as a
// live definition. The definition after the fences must still fail, so a fence
// that never closes cannot make the check pass.
test("the link check ignores definitions inside a fence after a list marker", () => {
  const shipped = new Set(["docs/a.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "- ```md",
        "  [bullet]: ../bullet.md",
        "  ```",
        "1. ```md",
        "   [ordered]: ../ordered.md",
        "   ```",
        "[after]: ../after.md",
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([
    "docs/a.md: ../after.md is not shipped (after.md)",
  ]);
});

// Requirement: a fence opened after a list marker ends with the list content.
// Usefulness: verifies a live definition after the list is read, not hidden by an
// unterminated fence. A blank line and a mismatched closer each leave the fence
// open in the list, so only the list end can expose the definitions after it.
test("the link check ends a list fence when the list content ends", () => {
  const shipped = new Set(["docs/a.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "- ```md",
        "  [blank]: ../blank.md",
        "",
        "[after-blank]: ../after-blank.md",
        "- ```md",
        "  [mismatch]: ../mismatch.md",
        "  ~~~",
        "[after-mismatch]: ../after-mismatch.md",
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([
    "docs/a.md: ../after-blank.md is not shipped (after-blank.md)",
    "docs/a.md: ../after-mismatch.md is not shipped (after-mismatch.md)",
  ]);
});

// Requirement: a dedented fence line ends the list fence before it opens a fence.
// Usefulness: verifies a top-level fence after an unfinished list fence takes its
// own level, so its sample definitions stay hidden and a live definition after it
// is read. Both fence characters are covered.
test("the link check opens a dedented fence at its own level", () => {
  const shipped = new Set(["docs/a.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "- ```md",
        "  [list]: ../list.md",
        "```",
        "[top]: ../top.md",
        "```",
        "[after]: ../after.md",
        "- ~~~md",
        "  [list-tilde]: ../list-tilde.md",
        "~~~",
        "[top-tilde]: ../top-tilde.md",
        "~~~",
        "[after-tilde]: ../after-tilde.md",
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([
    "docs/a.md: ../after.md is not shipped (after.md)",
    "docs/a.md: ../after-tilde.md is not shipped (after-tilde.md)",
  ]);
});

// Requirement: indented and fenced code lines are not reference definitions.
// Usefulness: prevents the reader from flagging code samples that look like
// definitions, which are not links. An info-string fence line must not end a block.
test("the link check ignores definitions inside fenced code and four-space indents", () => {
  const shipped = new Set(["docs/a.md"]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "```md",
        "```md",
        "[adr]: ../../adr/0001-hybrid-orchestrator-runtime.md",
        "```",
        "    [missing]: ../../missing.md",
        "[wrapped]:",
        "    ../wrapped.md",
        "[blank-label",
        "",
        "line]: ../missing-blank-label.md",
        "~~~",
        "[gone]: ../gone.md",
        "~~~",
      ].join("\n"),
    },
  ];
  expect(findUnshippedLinks(documents, shipped)).toEqual([]);
});

// Requirement: a relative anchor link in a tracked Markdown file names a heading of its target file.
// Usefulness: verifies every tracked Markdown anchor against the headings of its target, so a renamed
// heading cannot leave a silent stale link. No other check reads anchors.
test("every relative anchor in a tracked Markdown file matches a heading", async () => {
  const { documents } = await trackedListingAndDocuments();
  expect(documents.length).toBeGreaterThan(0);
  const problems = findStaleAnchors(documents);
  expect(problems, `Stale anchors in tracked Markdown files:\n${problems.join("\n")}`).toEqual([]);
});

// Requirement: a stale cross-file anchor and a stale same-file anchor each fail the anchor check.
// Usefulness: covers the detector itself on known-bad documents, so a broken matcher cannot make the
// real-file test pass. Valid same-file and cross-file anchors in the same documents must pass.
test("the anchor check flags a stale cross-file and same-file anchor", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "## Present",
        "[bad](b.md#missing)",
        "[badSame](#missing)",
        "[goodSame](#present)",
        "[good](b.md#present)",
      ].join("\n"),
    },
    { path: "docs/b.md", text: "## Present" },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#missing does not match a heading in docs/b.md",
    "docs/a.md: #missing does not match a heading in docs/a.md",
  ]);
});

// Requirement: each valid relative anchor form passes the anchor check.
// Usefulness: verifies cross-file and same-file anchors over headings with code spans, punctuation,
// link and emphasis text, underscores, and a repeated heading, plus the skipped forms: an absolute
// URL, a non-Markdown target, and a missing target file.
test("the anchor check passes every valid anchor form", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "## Same heading",
        "[cross](b.md#cross-file)",
        "[same](#same-heading)",
        "[code](b.md#the-prepare-guard)",
        "[punct](b.md#option-1-one-command-headless)",
        "[mixed](b.md#a-linked-and-emphasized-heading)",
        "[snake](b.md#the-snake_case-field)",
        "[repeat](b.md#repeated)",
        "[repeat1](b.md#repeated-1)",
        "[absolute](https://example.com/x.md#nope)",
        "[nonmd](notes.txt#nope)",
        "[missing](missing.md#nope)",
      ].join("\n"),
    },
    {
      path: "docs/b.md",
      text: [
        "## Cross file",
        "## The `prepare` guard",
        "## Option 1: one command (headless)",
        "## A [linked](https://example.com) and *emphasized* heading",
        "## The snake_case field",
        "## Repeated",
        "## Repeated",
      ].join("\n"),
    },
    { path: "docs/notes.txt", text: "plain text" },
  ];
  expect(findStaleAnchors(documents)).toEqual([]);
});

// Requirement: a heading that exists only inside a fenced code block does not satisfy an anchor.
// Usefulness: verifies the heading reader skips fenced code, so a sample heading in a fence cannot
// hide a stale link. The real heading after the fence must still satisfy its anchor.
test("the anchor check ignores a heading inside a fenced code block", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: ["[fenced](b.md#fenced-only)", "[real](b.md#real-heading)"].join("\n"),
    },
    {
      path: "docs/b.md",
      text: ["```md", "## Fenced only", "```", "", "## Real heading"].join("\n"),
    },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#fenced-only does not match a heading in docs/b.md",
  ]);
});

// Requirement: a heading line inside a front matter block gives no anchor, and a file that starts
// with --- and has no closing line has no front matter.
// Usefulness: verifies a # comment in YAML front matter cannot satisfy a link, a leading --- with no
// YAML key line is a thematic break whose headings count, and a fence line inside a YAML value
// cannot hide the first heading after the block, so a stale anchor to such a comment is reported,
// while headings after the closing --- still pass.
test("the anchor check ignores headings inside front matter", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[sample](b.md#supplies-the-session-id)",
        "[real](b.md#real-heading)",
        "[unclosed](c.md#comment-heading)",
        "[thematic](d.md#setup)",
        "[afterFence](e.md#real-heading)",
      ].join("\n"),
    },
    {
      path: "docs/b.md",
      text: ["---", "name: agent-loop", "# supplies the session id", "---", "## Real heading"].join(
        "\n",
      ),
    },
    {
      path: "docs/c.md",
      text: ["---", "# Comment heading", "## Second heading"].join("\n"),
    },
    {
      path: "docs/d.md",
      text: ["---", "# Setup", "", "[setup](#setup)", "", "---"].join("\n"),
    },
    {
      path: "docs/e.md",
      text: [
        "---",
        "name: agent-loop",
        "description: |",
        "  ```md",
        "  ## Sample heading",
        "---",
        "## Real heading",
      ].join("\n"),
    },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#supplies-the-session-id does not match a heading in docs/b.md",
  ]);
});

// Requirement: an inline link with a single-quoted or parenthesized title still returns its target.
// Usefulness: verifies a stale anchor in a titled inline link is reported, and a valid anchor in
// each title form passes, so the reader cannot drop a target by its title form. The shipped-link
// check must flag the same target reader output.
test("the anchor check reads inline links with single-quoted and parenthesized titles", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[badSingle](b.md#missing 'Title')",
        "[badParen](b.md#missing (Title))",
        "[goodSingle](b.md#present 'Title')",
        "[goodParen](b.md#present (Title))",
        '[goodDouble](b.md#present "Title")',
        "[gone](c.md#part 'Title')",
      ].join("\n"),
    },
    { path: "docs/b.md", text: "## Present" },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#missing does not match a heading in docs/b.md",
    "docs/a.md: b.md#missing does not match a heading in docs/b.md",
  ]);
  expect(findUnshippedLinks(documents, new Set(["docs/a.md", "docs/b.md"]))).toEqual([
    "docs/a.md: c.md#part is not shipped (docs/c.md)",
  ]);
});

// Requirement: escaped punctuation and code spans in a heading keep their literal text in the anchor.
// Usefulness: verifies an escaped <id> keeps id, a code span inside a link label drops the link
// destination, escaped or code-span underscores stay, and one padding space is stripped from each
// side of a code span, so each valid form passes and each stale form is reported.
test("the anchor check handles escapes and code spans in headings", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[config](b.md#configure-id)",
        "[see](b.md#see-foo)",
        "[escaped](b.md#the-_private_-field)",
        "[code](b.md#the-snake_case-field)",
        "[star](b.md#a-star-and-draft)",
        "[type](b.md#type-code-now)",
        "[badConfig](b.md#configure)",
        "[badSee](b.md#see-bar)",
      ].join("\n"),
    },
    {
      path: "docs/b.md",
      text: [
        "## Configure \\<id\\>",
        "## See [`foo`](bar.md)",
        "## The \\_private\\_ field",
        "## The `snake_case` field",
        "## A \\*star\\* and \\[draft\\]",
        "## Type `` `code` `` now",
      ].join("\n"),
    },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#configure does not match a heading in docs/b.md",
    "docs/a.md: b.md#see-bar does not match a heading in docs/b.md",
  ]);
});

// Requirement: a fence that opens inside a block quote ends at the first line with no > marker.
// Usefulness: verifies a heading after a quoted code example is read, so a valid link to it passes,
// while a heading sample inside the quoted fence stays hidden and its anchor is reported. The same
// end rule must expose a reference definition after the quoted fence.
test("the anchor check ends a block quote fence when the quote ends", () => {
  const documents = [
    {
      path: "docs/a.md",
      text: ["[sample](b.md#quoted-sample)", "[after](b.md#after-quote)"].join("\n"),
    },
    {
      path: "docs/b.md",
      text: ["> ```md", "> ## Quoted sample", "## After quote"].join("\n"),
    },
  ];
  expect(findStaleAnchors(documents)).toEqual([
    "docs/a.md: b.md#quoted-sample does not match a heading in docs/b.md",
  ]);
  const shippedDocuments = [
    {
      path: "docs/a.md",
      text: ["> ```md", "> [sample]: ../sample.md", "[after]: ../after.md"].join("\n"),
    },
  ];
  expect(findUnshippedLinks(shippedDocuments, new Set(["docs/a.md"]))).toEqual([
    "docs/a.md: ../after.md is not shipped (after.md)",
  ]);
});

// Requirement: a relative link in a tracked Markdown file names a tracked file or a directory that holds one.
// Usefulness: verifies every relative link in every tracked Markdown file, so a renamed or removed
// target cannot leave a silent broken link. No other check reads the links of unshipped Markdown files.
test("every relative link in a tracked Markdown file names an existing target", async () => {
  const { paths, documents } = await trackedListingAndDocuments();
  expect(paths.length).toBeGreaterThan(0);
  expect(documents.length).toBeGreaterThan(0);
  const problems = findMissingLinkTargets(documents, new Set(paths));
  expect(
    problems,
    `Missing link targets in tracked Markdown files:\n${problems.join("\n")}`,
  ).toEqual([]);
});

// Requirement: a relative link to a missing target fails the tracked-link check.
// Usefulness: covers a missing target, an exact-case mismatch, a trailing slash on a file, a
// code-span label with a missing target, and an encoded backslash, which the repository-wide
// test cannot show because the tracked files hold no such link after the fixes, so a broken
// matcher cannot make the repository-wide test pass. Existing files and directories, with or
// without a trailing slash, a URL-encoded path, a query and anchor suffix, a URL scheme, a
// protocol-relative target, an anchor-only target, an inline-code example, and a fenced
// example must pass.
test("the tracked-link check flags a relative target that does not exist", () => {
  const tracked = new Set([
    "docs/a.md",
    "docs/b.md",
    "docs/my file.md",
    "README.md",
    "adr/0001-x.md",
  ]);
  const documents = [
    {
      path: "docs/a.md",
      text: [
        "[exists](b.md)",
        "[dir](../adr)",
        "[dirSlash](../adr/)",
        "[root](..)",
        "[encoded](my%20file.md)",
        "[query](b.md?x=1#part)",
        "[anchorOnly](#section)",
        "[site](https://example.com/missing.md)",
        "[proto](//example.com/missing.md)",
        "[missing](c.md)",
        "[case](B.md)",
        "[fileSlash](b.md/)",
        "[backslash](docs%5Creference%5Crole.md)",
        "[`code`](missing-label.md)",
        "`[inline](missing-inline.md)`",
        "```md",
        "[fenced](missing-fenced.md)",
        "```",
      ].join("\n"),
    },
    { path: "README.md", text: "[adr](adr/0001-x.md#top)" },
  ];
  expect(findMissingLinkTargets(documents, tracked)).toEqual([
    "docs/a.md: c.md does not exist (docs/c.md)",
    "docs/a.md: B.md does not exist (docs/B.md)",
    "docs/a.md: b.md/ does not exist (docs/b.md)",
    "docs/a.md: docs%5Creference%5Crole.md does not exist (docs/docs\\reference\\role.md)",
    "docs/a.md: missing-label.md does not exist (docs/missing-label.md)",
  ]);
});
