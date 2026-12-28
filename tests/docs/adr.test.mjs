import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { readUserDocs } from "../fs-helpers.mjs";

const adrDir = fileURLToPath(new URL("../../adr", import.meta.url));
const repoRoot = resolve(adrDir, "..");
const adr19 = "adr/0019-opt-in-workspace-write-sandbox-for-the-codex-reviewer.md";
const readRepoFile = (path) => readFile(join(repoRoot, path), "utf8");

// The five accepted gaps of issue #421, each as the phrases that identify it.
const SANDBOX_GAPS = [
  ["detection-only enforcement", [/detective/i, /MutationError/, /no revert|does not revert/i]],
  [
    "snapshot blind spots",
    [/ignored file/i, /outside the repository/i, /restores? before/i, /other refs/i],
  ],
  ["remote GitHub writes", [/remote/i, /push.*merge.*review.*comment/i, /#422/]],
  ["prompt-injection blast radius", [/prompt-injection/i]],
  [
    "unelevated Windows sandbox",
    [/unelevated Windows/i, /EPERM/, /docs\/reference\/parent-guard\.md/],
  ],
];
const ALLOWED_STATUSES = new Set([
  "proposed",
  "accepted",
  "deprecated",
  "superseded",
  "partially-superseded",
]);
const INDEX_STATUS =
  "(?:proposed|accepted|deprecated|(?:partially-)?superseded by \\d{4}(?:, \\d{4})*)";
const INDEX_ENTRY = new RegExp(`^- (\\d{4}) — \\[[^\\]]+\\]\\(([^)]+)\\) — (${INDEX_STATUS})$`);
const ADR_LINK = /\[([^\]]*)\]\(([^)]+)\)/g;
const SUPERSEDED_BY_ALL = /\b(?:partially )?superseded by\b/gi;
const SUPERSEDES_STATEMENT = /^(?:this adr(?: also)? |it(?: also)? )?(?:partially )?supersedes\b/i;

/** Removes a list marker or bold wrapper before a supersede statement is matched. */
function statementText(sentence) {
  return sentence
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/^\*\*(.*)\*\*$/, "$1");
}

/** Returns true when a link claims an ADR through its text or destination. */
function isAdrLink(link) {
  return link.displayed !== null || /^\d{4}-/.test(link.fileName);
}

/** Groups the text into paragraphs and list items with their line ranges. */
function blocksOf(text) {
  const lines = text.split("\n");
  const blocks = [];
  let current = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };
  lines.forEach((line, index) => {
    if (!line.trim()) {
      flush();
      return;
    }
    if (/^#{1,6}\s+/.test(line)) {
      flush();
      blocks.push({ start: index, end: index, lines: [line] });
      return;
    }
    if (/^\s*[-*]\s+/.test(line)) flush();
    if (!current) current = { start: index, end: index, lines: [line] };
    else {
      current.end = index;
      current.lines.push(line);
    }
  });
  flush();
  return blocks.map((block) => ({
    start: block.start,
    end: block.end,
    text: block.lines.map((line) => line.trim()).join(" "),
  }));
}

/** Returns the problems of every ADR link in a supersede relation. */
function adrLinkProblems(adr, relations, byPath) {
  const problems = new Set();
  for (const link of [...relations.supersedes, ...relations.supersededBy]) {
    const target = byPath.get(link.path);
    if (!target) {
      problems.add(`ADR ${adr.number} supersede link targets ${link.destination}, not an ADR file`);
    } else if (link.displayed && link.displayed !== target.number) {
      problems.add(
        `ADR ${adr.number} link text names ADR ${link.displayed} but links ${target.name}`,
      );
    }
  }
  return [...problems];
}

/** Reads every ADR file with its number, file name, status, and text. */
async function readAdrs() {
  const names = (await readdir(adrDir)).filter((name) => /^\d{4}-.+\.md$/.test(name));
  return Promise.all(
    names.map(async (name) => {
      const text = await readFile(join(adrDir, name), "utf8");
      const status = text.match(/^## Status\s*\n+\s*(\S+)/m)?.[1];
      return { number: name.slice(0, 4), name, status, text };
    }),
  );
}

/** Returns the line indexes of the `Supersedes` section, bounded by a heading of level 1 or 2. */
function supersedesSectionLines(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^##\s+Supersedes\s*$/i.test(line));
  const indexes = new Set();
  if (start === -1) return indexes;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^#{1,2}\s+/.test(lines[index])) break;
    indexes.add(index);
  }
  return indexes;
}

/** Splits a line into sentences so a supersede phrase stays with its own links. */
function sentencesOf(line) {
  return line.split(/(?<=[.!?])\s+/);
}

/**
 * Returns the index where the clause that the supersede phrase from `from` governs ends.
 * A conjunction that does not introduce a link, or a semicolon, ends that clause.
 * Text inside a link is not a clause boundary.
 */
function supersedeClauseEnd(sentence, from = 0) {
  const links = [...sentence.matchAll(ADR_LINK)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const breakPattern = /;|[,;]?\s+(?:and|but|while|whereas|although|yet)\s+(\S)/gi;
  for (const match of sentence.matchAll(breakPattern)) {
    if (match.index < from) continue;
    if (links.some((link) => match.index >= link.start && match.index < link.end)) continue;
    if (match[1] !== "[") return match.index;
  }
  return sentence.length;
}

/** Returns the last supersede phrase that starts before `end`, if any. */
function lastSupersededByPhrase(sentence, end) {
  let last = null;
  for (const match of sentence.slice(0, end).matchAll(SUPERSEDED_BY_ALL)) last = match;
  return last;
}

/** Resolves one Markdown link against the ADR directory and reads its displayed ADR number. */
function linkParts(match) {
  const destination = match[2].trim().split("#")[0].split("?")[0];
  const path = resolve(adrDir, destination);
  return {
    destination,
    path,
    fileName: basename(path),
    displayed: match[1].match(/\bADR (\d{4})\b/)?.[1] ?? null,
    index: match.index,
  };
}

/** Collects the supersedes and superseded-by relations that one ADR states. */
function relationsOf(adr) {
  const section = supersedesSectionLines(adr.text);
  const supersedes = [];
  const supersededBy = [];
  for (const block of blocksOf(adr.text)) {
    const inSection = section.has(block.start) && section.has(block.end);
    for (const sentence of sentencesOf(block.text)) {
      const clauseEnd = supersedeClauseEnd(sentence);
      for (const match of sentence.matchAll(ADR_LINK)) {
        const link = linkParts(match);
        if (!isAdrLink(link)) continue;
        const phrase = lastSupersededByPhrase(sentence, link.index);
        if (phrase && link.index < supersedeClauseEnd(sentence, phrase.index + phrase[0].length)) {
          supersededBy.push(link);
        }
        if (
          inSection ||
          (link.index < clauseEnd && SUPERSEDES_STATEMENT.test(statementText(sentence)))
        ) {
          supersedes.push(link);
        }
      }
    }
  }
  return { supersedes, supersededBy };
}

// Usefulness: checks the ADR index, one row per ADR, status values, and two-way supersede links — no test covers these.
test("the ADR index and supersede links follow the ADR rules", async () => {
  const adrs = await readAdrs();
  const byNumber = new Map(adrs.map((adr) => [adr.number, adr]));
  const readme = await readFile(join(adrDir, "README.md"), "utf8");
  const entries = new Map();
  const problems = new Set();

  for (const line of readme.split("\n")) {
    if (!/^- \d{4} — /.test(line)) continue;
    const match = line.match(INDEX_ENTRY);
    if (!match) {
      problems.add(
        `index entry has no file, status, and replacement-number form: ${line.slice(0, 80)}`,
      );
      continue;
    }
    if (entries.has(match[1])) {
      problems.add(`ADR ${match[1]} has more than one index entry`);
    }
    entries.set(match[1], { path: match[2], status: match[3].split(" by ")[0] });
  }

  for (const adr of adrs) {
    if (!ALLOWED_STATUSES.has(adr.status)) {
      problems.add(`ADR ${adr.number} has status ${JSON.stringify(adr.status)}`);
    }
    const entry = entries.get(adr.number);
    if (!entry) {
      problems.add(`ADR ${adr.number} has no index entry`);
      continue;
    }
    if (entry.path !== adr.name) {
      problems.add(`ADR ${adr.number} index links ${entry.path}, not ${adr.name}`);
    }
    if (entry.status !== adr.status) {
      problems.add(
        `ADR ${adr.number} index status ${JSON.stringify(entry.status)} does not match ${JSON.stringify(adr.status)}`,
      );
    }
  }

  for (const [number, entry] of entries) {
    if (!byNumber.has(number)) {
      problems.add(`index entry ${number} links ${entry.path}, which has no ADR file`);
    }
  }

  const byPath = new Map(adrs.map((adr) => [join(adrDir, adr.name), adr]));
  const relations = new Map(adrs.map((adr) => [adr.number, relationsOf(adr)]));
  for (const adr of adrs) {
    const adrRelations = relations.get(adr.number);
    for (const problem of adrLinkProblems(adr, adrRelations, byPath)) problems.add(problem);
    for (const link of adrRelations.supersededBy) {
      const target = byPath.get(link.path);
      if (!target) continue;
      const targetRelations = relations.get(target.number);
      if (
        !targetRelations.supersedes.some((backlink) => backlink.path === join(adrDir, adr.name))
      ) {
        problems.add(`ADR ${target.number} has no Supersedes backlink to ADR ${adr.number}`);
      }
    }
  }

  expect([...problems]).toEqual([]);
});

// Usefulness: requires an ADR link to name an existing ADR file — a missing or .txt destination must fail.
test("an ADR supersede link must target an existing ADR file", () => {
  const adr = {
    number: "0068",
    name: "0068-example.md",
    text: "## Status\n\nsuperseded\n\nSuperseded by [ADR 0076](0076-no-such-adr.md) and [ADR 0076](0076-notes.txt).\n",
  };
  const problems = adrLinkProblems(
    adr,
    relationsOf(adr),
    new Map([[join(adrDir, "0068-example.md"), { number: "0068", name: "0068-example.md" }]]),
  );
  expect(problems).toHaveLength(2);
});

// Usefulness: joins wrapped status lines before matching, so a supersede phrase still finds its ADR link.
test("a wrapped supersede statement still finds its ADR link", () => {
  const adr = {
    number: "0085",
    name: "0085-example.md",
    text: "## Status\n\nsuperseded\n\nPartially supersedes\n[ADR 0081: Example](0081-example.md).\n",
  };
  const links = relationsOf(adr).supersedes.map((link) => link.fileName);
  expect(links).toEqual(["0081-example.md"]);
});

// Usefulness: a related citation after a new predicate is not governed by the supersede phrase, so it must not count as a backlink (issue #1662).
test("a related citation in a supersede sentence is not a backlink", () => {
  const adr = {
    number: "0100",
    name: "0100-example.md",
    text: "## Status\n\naccepted\n\nPartially supersedes [ADR 0069: Example](0069-example.md) and cites [ADR 0068: Example](0068-example.md) as related background.\n",
  };
  const links = relationsOf(adr).supersedes.map((link) => link.fileName);
  expect(links).toEqual(["0069-example.md"]);
});

// Usefulness: an adverb before a new predicate still ends the governed clause, so the later link is not a backlink (issue #1662).
test("an adverb before a new predicate still ends the supersede clause", () => {
  const adr = {
    number: "0100",
    name: "0100-example.md",
    text: "## Status\n\naccepted\n\nPartially supersedes [ADR 0069: Example](0069-example.md) and also cites [ADR 0068: Example](0068-example.md) as related background.\n",
  };
  const links = relationsOf(adr).supersedes.map((link) => link.fileName);
  expect(links).toEqual(["0069-example.md"]);
});

// Usefulness: a related citation after a new predicate is not governed by the Superseded by phrase, so it must not count as a backlink (issue #1675).
test("a related citation in a superseded-by sentence is not a backlink", () => {
  const adr = {
    number: "0100",
    name: "0100-example.md",
    text: "## Status\n\nsuperseded\n\nSuperseded by [ADR 0101: Example](0101-example.md) and cites [ADR 0099: Example](0099-example.md) as related background.\n",
  };
  const links = relationsOf(adr).supersededBy.map((link) => link.fileName);
  expect(links).toEqual(["0101-example.md"]);
});

// Usefulness: treats every ADR link in the Supersedes section as a backlink, in a plain paragraph too.
test("a plain paragraph under Supersedes counts as a backlink", () => {
  const adr = {
    number: "0095",
    name: "0095-example.md",
    text: "## Status\n\naccepted\n\n## Supersedes\n\nThis ADR replaces [ADR 0081: Example](0081-example.md).\n\n## Date\n\n2026-11-08\n",
  };
  const links = relationsOf(adr).supersedes.map((link) => link.fileName);
  expect(links).toEqual(["0081-example.md"]);
});

// Usefulness: resolves links against the ADR directory, so a wrong directory or parent path fails.
test("an ADR link resolves against the ADR directory", () => {
  const adr = {
    number: "0068",
    name: "0068-example.md",
    text: "## Status\n\nsuperseded\n\nSuperseded by [ADR 0076](0076-example.md), [ADR 0076](adr/0076-example.md), and [ADR 0076](../0076-example.md).\n",
  };
  const byPath = new Map([
    [join(adrDir, "0068-example.md"), { number: "0068", name: "0068-example.md" }],
    [join(adrDir, "0076-example.md"), { number: "0076", name: "0076-example.md" }],
  ]);
  const problems = adrLinkProblems(adr, relationsOf(adr), byPath);
  expect(problems).toHaveLength(2);
});

// Usefulness: verifies ADR 0095 supersedes each temporary directory reporting rule and keeps the safety rules (issue #1616).
test("ADR 0095 supersedes the temporary directory reporting rules and keeps the safety rules", async () => {
  const adr95 = await readFile(
    join(adrDir, "0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md"),
    "utf8",
  );
  const superseded = [
    ["0076", "0076-leave-out-an-inherited-tmpdir-entry-that-the-settle-re-read-no-longer-holds.md"],
    ["0081", "0081-re-check-the-inherited-tmpdir-names-before-the-finish-summary.md"],
    ["0082", "0082-wait-for-a-reported-inherited-tmpdir-name-to-vanish.md"],
    ["0085", "0085-let-the-tmpdir-re-check-read-a-terminal-run.md"],
    ["0093", "0093-report-a-held-inherited-tmpdir-name-apart-from-the-possible-leftovers.md"],
  ];
  for (const [number, name] of superseded) {
    const text = await readFile(join(adrDir, name), "utf8");
    expect(text).toMatch(/## Status\s+superseded/);
    expect(text).toContain("[ADR 0095:");
    expect(adr95).toContain(`[ADR ${number}:`);
  }
  expect(adr95).toMatch(/## Status\s+partially-superseded/);
  expect(adr95).toContain("[ADR 0108:");
  expect(adr95).toMatch(/no automatic `open` item/i);
  expect(adr95).toMatch(/ADR 0047|ADR 0068/);
  expect(adr95).toMatch(/detection limits/i);
  const readme = await readFile(join(adrDir, "README.md"), "utf8");
  const adr68 = readme.split("\n").find((line) => line.startsWith("- 0068"));
  expect(adr68).not.toContain("qualified by ADR 0076");
  expect(adr68).not.toContain("every entry");
  const adr68Text = await readFile(
    join(adrDir, "0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md"),
    "utf8",
  );
  expect(adr68Text).toContain("ADR 0095");
});

// Usefulness: verifies ADR 0019 names all five accepted gaps of the issue, so the record of what
// the opt-in gives up cannot lose one.
test("ADR 0019 names the five accepted gaps", async () => {
  const text = await readRepoFile(adr19);
  for (const [, patterns] of SANDBOX_GAPS) {
    for (const pattern of patterns) {
      expect(text).toMatch(pattern);
    }
  }
});

// Usefulness: verifies the user docs and the orchestrator instructions describe the opt-in as ADR
// 0019 does. The text names the flag, the sandbox mode, the network option, the ADR, and each gap.
test("the user docs describe the reviewer sandbox opt-in consistently with ADR 0019", async () => {
  const text = await readUserDocs(repoRoot);
  expect(text).toContain("--reviewer-workspace-write");
  expect(text).toContain("workspace-write");
  expect(text).toContain("network_access=false");
  expect(text).toMatch(/ADR 0019/);
  expect(text).toMatch(/detect/i);
  expect(text).toMatch(/ignored file/i);
  expect(text).toMatch(/remote state/i);
  expect(text).toMatch(/instruction/i);
  expect(text).toMatch(/unelevated Windows/i);
});

// Usefulness: verifies acceptance #1926: ADR 0106 decision 6 states the non-default-base body read of the batch.
test("ADR 0106 states the non-default-base PR body read", async () => {
  const text = (await readRepoFile("adr/0106-foreground-batch-scheduling.md")).replace(/\s+/g, " ");
  expect(text).toMatch(
    /batch reads the body of each open pull request whose base is not the default branch/i,
  );
  expect(text).toMatch(/keyword grammar[^.]*repository limit[^.]*ignored contexts/i);
  expect(text).toContain("https://github.com/andromarces/agent-loops/issues/1926");
});

// Usefulness: verifies ADR 0019 supersedes ADR 0001 in both directions and in the index. It
// restates the decisions of ADR 0001 that still hold, so no live decision is lost.
test("ADR 0019 supersedes ADR 0001 and restates what still holds", async () => {
  const adr1 = await readRepoFile("adr/0001-hybrid-orchestrator-runtime.md");
  const text = await readRepoFile(adr19);
  const index = await readRepoFile("adr/README.md");
  expect(adr1).toMatch(/## Status\s+superseded/);
  expect(adr1).toMatch(/Superseded by \[ADR 0019[^\]]*\]\(0019-/);
  expect(text).toMatch(/## Status\s+partially-superseded/);
  expect(text).toMatch(/Supersedes \[ADR 0001[^\]]*\]\(0001-hybrid-orchestrator-runtime\.md\)/);
  // The parts of ADR 0001 that still hold.
  expect(text).toMatch(/read-only by default/i);
  expect(text).toMatch(/orchestrator[^.]*read-only/i);
  expect(text).toMatch(/two-layer/i);
  expect(text).toMatch(/run_worker/);
  expect(text).toMatch(/--max-steps/);
  expect(text).toMatch(/one repair turn/i);
  expect(text).toMatch(/changed, verified, deferred, notDone, open|`changed`, `verified`/);
  const row = (n) => index.split("\n").find((line) => line.startsWith(`- ${n} — [`));
  expect(row("0001")).toMatch(/ — superseded by 0019$/);
  expect(row("0019")).toMatch(/ — partially-superseded by (?:\d{4}, )*0038(?:, \d{4})*$/);
});

const INDEX_ROW = new RegExp(`^- \\d{4} — \\[[^\\]]+\\]\\(\\d{4}-[^)]+\\.md\\) — ${INDEX_STATUS}$`);

// Usefulness: keeps every index row to number, linked title, status, and replacement numbers.
// It fails if a summary sentence or a second row shape returns (issue #1939), which no other test
// covers.
test("the ADR index holds no summary text", async () => {
  const readme = await readFile(join(adrDir, "README.md"), "utf8");
  const rows = readme.split("\n").filter((line) => /^- \d{4} /.test(line));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter((line) => !INDEX_ROW.test(line))).toEqual([]);
});

// Usefulness: requires INDEX_ROW to reject the old linked form and malformed statuses, which no test pins.
test("the ADR index row pattern accepts only the short form", () => {
  const base = "- 0255 — [Title](0255-title.md) — ";
  expect(INDEX_ROW.test(`${base}accepted`)).toBe(true);
  expect(INDEX_ROW.test(`${base}partially-superseded by 0322, 0325`)).toBe(true);
  for (const bad of [
    `${base}superseded — Superseded by [ADR 0019](0019-title.md).`,
    `${base}accepted — A summary sentence.`,
    `${base}superseded`,
    `${base}superseded by 0019,`,
    `${base}accepted by 0019`,
  ]) {
    expect(INDEX_ROW.test(bad), bad).toBe(false);
  }
});

/** Groups a Markdown file into its heading sections. */
function sectionsOf(text) {
  const sections = [];
  let current = { heading: "", lines: [] };
  for (const line of text.split("\n")) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      sections.push(current);
      current = { heading: heading[1], lines: [] };
    } else current.lines.push(line);
  }
  sections.push(current);
  return sections;
}

/** Returns the ADR numbers that the supersede statements of `text` name as superseding this ADR. */
function supersededByNumbers(text) {
  const found = new Set();
  for (const section of sectionsOf(text)) {
    const isStatus = /^Status\b/i.test(section.heading);
    const isSupersededBy = /^Superseded by\b/i.test(section.heading);
    if (!isStatus && !isSupersededBy) continue;
    if (isSupersededBy) {
      for (const match of section.heading.matchAll(/(\d{4})-[^)]*\.md/g)) found.add(match[1]);
    }
    for (const block of section.lines.join("\n").split(/\n\s*\n/)) {
      const flat = block.replace(/\s+/g, " ").trim();
      for (const sentence of flat.split(/(?<=[.!?])\s+/)) {
        for (const match of sentence.matchAll(
          /\[[^\]]*\]\((\d{4})-[^)]*\.md\)[^.]{0,160}?supersedes this ADR/gi,
        )) {
          found.add(match[1]);
        }
        const phrase = sentence.match(/(?:partially )?superseded by|is replaced by/i);
        if (!phrase) continue;
        const after = sentence.slice(phrase.index + phrase[0].length);
        for (const match of after.matchAll(/(\d{4})-[^)]*\.md/g)) found.add(match[1]);
      }
    }
  }
  return [...found].sort();
}

// Usefulness: requires each index row to list exactly the replacement numbers of its ADR file, so
// the index cannot drift from the record it points at (issue #1939). No other test compares them.
test("each ADR index row lists the Superseded by links of its ADR file", async () => {
  const adrs = await readAdrs();
  const readme = await readFile(join(adrDir, "README.md"), "utf8");
  const rows = new Map();
  for (const line of readme.split("\n")) {
    const match = line.match(INDEX_ENTRY);
    if (!match) continue;
    const [, number, , status] = match;
    const numbers = status.includes(" by ") ? status.split(" by ")[1].split(", ") : [];
    rows.set(number, numbers);
  }
  const problems = [];
  for (const adr of adrs) {
    const expected = supersededByNumbers(adr.text);
    const actual = [...(rows.get(adr.number) ?? [])].sort();
    if (expected.join() !== actual.join()) {
      problems.push(`ADR ${adr.number} row lists [${actual}] but its file lists [${expected}]`);
    }
  }
  expect(problems).toEqual([]);
});

// Usefulness: acceptance #2280 — ADR 0237's raw-read consequences apply to the command form only,
// and ADR 0238 states that the append JSON read rejects a truncated reply, so neither record claims
// a cut read passes for an append.
test("ADR 0237 scopes the raw-read consequences and ADR 0238 states the append JSON read", async () => {
  const adr237 = await readRepoFile("adr/0237-check-the-re-read-before-a-body-lock-restore.md");
  const adr238 = await readRepoFile("adr/0238-add-an-append-mode-to-body-lock.md");
  expect(adr237).toMatch(/Known limit[\s\S]{0,160}command form/i);
  expect(adr237).toMatch(/command form[\s\S]{0,120}read forms/i);
  expect(adr237).toMatch(/append.mode part[\s\S]{0,120}superseded by[\s\S]{0,80}0238/i);
  expect(adr238).toMatch(/append mode[\s\S]{0,200}(?:truncated|unparseable|JSON)/i);
  expect(adr238).toMatch(/truncated[\s\S]{0,120}(?:fail|parse)/i);
  expect(adr238).toMatch(/Known limit \(command form\)/i);
  expect(adr238).not.toMatch(/Known limit:\*\* a non-empty/i);
  expect(adr238).toMatch(/first read[\s\S]{0,160}no edit/i);
  expect(adr238).toMatch(
    /re-read[\s\S]{0,200}(?:append write|write that already ran)[\s\S]{0,160}further write/i,
  );
  expect(adr238).toMatch(/Supersedes[\s\S]{0,700}known-limit consequence/i);
  expect(adr238).toMatch(/Supersedes[\s\S]{0,700}unchanged-read consequence/i);
});
