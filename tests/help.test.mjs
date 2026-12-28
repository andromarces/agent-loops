import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vite-plus/test";
import { main, parseArgs } from "../src/cli.mjs";
import { printHelp } from "../src/help.mjs";
import { setLogsToStderr } from "../src/lib/log.mjs";
import { parseRoleArgs } from "../src/role/index.mjs";

function render(print) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    print();
    return log.mock.calls.map((call) => call.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
}

async function renderRoleHelp() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await main(["role", "--help"]);
    return log.mock.calls.map((call) => call.join(" ")).join("\n");
  } finally {
    log.mockRestore();
    setLogsToStderr(false);
  }
}

async function renderBatchStartHelp() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await main(["batch", "start", "--help"]);
    return log.mock.calls.map((call) => call.join(" ")).join("\n");
  } finally {
    log.mockRestore();
    setLogsToStderr(false);
  }
}

// The flag spec of a help entry, before its description column.
function specFlags(line) {
  if (!/^ {2}(?:--[a-z]|-[a-zA-Z],)/.test(line)) return [];
  const spec = line.trimEnd().slice(2).split(/ {2,}/)[0];
  return spec.match(/--[a-z0-9-]+\*?/g) ?? [];
}

function sectionFlags(help, header) {
  const lines = help.split("\n");
  const start = lines.indexOf(`${header}:`);
  const flags = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === "") continue;
    if (!lines[i].startsWith("  ")) break;
    flags.push(...specFlags(lines[i]));
  }
  return flags;
}

// The multi-flag summary lines of the headless role-flag section.
function roleSummaryFlags(help) {
  const lines = help.split("\n");
  const start = lines.indexOf("Role flags:");
  const flags = new Set();
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === "") continue;
    if (!lines[i].startsWith("  ")) break;
    const spec = lines[i].trimEnd().slice(2).split(/ {2,}/)[0];
    if (!spec.includes(" / ")) continue;
    for (const flag of spec.match(/--[a-z0-9-]+/g) ?? []) flags.add(flag);
  }
  return flags;
}

// `--worker*` stands for every listed flag with that prefix.
function expand(flags, known) {
  return flags.flatMap((flag) =>
    flag.endsWith("*")
      ? [...known].filter(
          (candidate) => !candidate.endsWith("*") && candidate.startsWith(flag.slice(0, -1)),
        )
      : [flag],
  );
}

function summaryBlock(help) {
  const lines = help.split("\n");
  const start = lines.findIndex((line) => /^ {2}agent-loop role {2,}\S/.test(line));
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length && /^ {32}\S/.test(lines[i]); i++) {
    block.push(lines[i]);
  }
  return block.join(" ");
}

function roleSummaryBlock(roleHelp) {
  const lines = roleHelp.split("\n");
  let i = lines.findIndex((line) => line.startsWith("Usage: agent-loop role [")) + 1;
  while (lines[i] === "") i++;
  const block = [];
  while (i < lines.length && lines[i] !== "") block.push(lines[i++]);
  return block.join(" ");
}

// Usefulness: every flag that the help lists parses in its mode, so no reader meets Unknown argument (#1641).
test("each flag in the rendered help is accepted by its mode parser", async () => {
  const headless = render(printHelp);
  const roleHelp = await renderRoleHelp();
  const roleFlagTokens = sectionFlags(headless, "Role flags");
  const optionFlagTokens = sectionFlags(headless, "Options");
  const namedFlags = roleHelp.match(/--[a-z0-9-]+/g) ?? [];
  const known = new Set([...roleFlagTokens, ...optionFlagTokens, ...namedFlags]);

  expect(roleFlagTokens.length).toBeGreaterThan(0);
  expect(optionFlagTokens.length).toBeGreaterThan(0);

  for (const flag of new Set(expand(roleFlagTokens, known))) {
    expect(() => parseRoleArgs([flag])).not.toThrow(`Unknown argument: ${flag}`);
  }
  for (const flag of new Set(expand(optionFlagTokens, known))) {
    // --help and --version print and exit instead of parsing into an option.
    if (flag === "--help" || flag === "--version") continue;
    expect(() => parseArgs([flag])).not.toThrow(`Unknown argument: ${flag}`);
  }
  for (const flag of new Set(expand(namedFlags, known))) {
    expect(() => parseRoleArgs([flag])).not.toThrow(`Unknown argument: ${flag}`);
  }
});

// Usefulness: the summary lines name every worker and reviewer role flag that the detailed
// entries list, so a missing alias such as --reviewer-workspace-write is caught.
test("the role-flag summary names every worker and reviewer role flag", () => {
  const headless = render(printHelp);
  const detailed = sectionFlags(headless, "Role flags").filter(
    (flag) => flag.startsWith("--worker") || flag.startsWith("--reviewer"),
  );
  const summary = roleSummaryFlags(headless);
  expect(detailed.length).toBeGreaterThan(0);
  for (const flag of detailed) {
    expect(summary.has(flag), `the role-flag summary omits ${flag}`).toBe(true);
  }
});

// Usefulness: both role summaries name every dispatched operation, so no supported operation is hidden (#1641).
test("both role summaries name every dispatched operation", async () => {
  const headless = render(printHelp);
  const roleHelp = await renderRoleHelp();
  const usage = roleHelp.split("\n").find((line) => line.startsWith("Usage: agent-loop role ["));
  const operations = usage.slice(usage.indexOf("[") + 1, usage.indexOf("]")).split("|");
  expect(operations.length).toBeGreaterThan(1);

  const headlessSummary = summaryBlock(headless);
  const roleSummary = roleSummaryBlock(roleHelp);
  for (const operation of operations) {
    expect(headlessSummary).toContain(operation);
    expect(roleSummary).toContain(operation);
  }
});

// Usefulness: the batch help states the three item kinds and how a mixed request becomes items.
test("the batch help names item kinds and the mixed-request path", () => {
  const help = render(printHelp);
  expect(help).toContain("--items-file <path>");
  expect(help).toContain("issue, pr, or task");
  expect(help).toContain("mixed request");
  expect(help).toContain("--reviewer-workspace-write");
});

// Usefulness: help and batch docs state the compact status default, --full, bounds, and summary (issue 2725).
test("the batch help and docs state the compact status default", async () => {
  const batchHelp = (await renderBatchStartHelp()).replace(/\s+/g, " ");
  const topHelp = render(printHelp).replace(/\s+/g, " ");
  const reference = (
    await readFile(new URL("../docs/reference/batch.md", import.meta.url), "utf8")
  ).replace(/\s+/g, " ");
  const runs = (
    await readFile(new URL("../docs/orchestrator/batch-runs.md", import.meta.url), "utf8")
  ).replace(/\s+/g, " ");
  for (const text of [batchHelp, topHelp]) {
    expect(text).toContain("--full");
    expect(text).toContain("20 entries");
    expect(text).toContain("compact loop entry");
    expect(text).toContain("one-line JSON without task text");
    expect(text).toContain("full indented JSON");
    expect(text).toContain("loop status counts");
  }
  expect(batchHelp).toContain("batch status [--batch <id>] [--full]");
  for (const text of [batchHelp, reference, runs]) {
    expect(text).toContain("pathsTotal");
    expect(text).toContain("conflictsTotal");
    expect(text).toContain("overlappingPathsTotal");
    expect(text).toContain("--full");
  }
  expect(runs).toContain("20 entries");
  expect(reference).toContain("compact loop entry");
});

// Usefulness: the batch and top-level help state the fallback and manual continuation rules with
// the same facts as the docs and the runtime decision.
test("the batch and top-level help state the fallback and continuation facts", async () => {
  const batchHelp = (await renderBatchStartHelp()).replace(/\s+/g, " ");
  const topHelp = render(printHelp).replace(/\s+/g, " ");
  for (const help of [batchHelp, topHelp]) {
    expect(help).toMatch(
      /only an item with no earlier attempt starts with the fallback after that refusal, or is skipped/i,
    );
    expect(help).toMatch(/a started loop changes only after its own refusal/i);
    expect(help).toMatch(
      /a manual --continue-from takes a new worker model when the latest worker turn was refused/i,
    );
  }
});

// Usefulness: help and batch docs state the rate-limit fallback rules without incompatible lists.
// Not redundant: no other test reads these rate-limit action lists together.
test("help and batch docs state the rate-limit fallback rules consistently", async () => {
  const batchHelp = (await renderBatchStartHelp()).replace(/\s+/g, " ");
  const topHelp = render(printHelp).replace(/\s+/g, " ");
  for (const help of [batchHelp, topHelp]) {
    expect(help).toMatch(
      /a started loop changes only after its own refusal, no-route, or rate-limit abort/i,
    );
    expect(help).toMatch(
      /a fresh queued item uses a usable fallback while its primary model is refused or rate limited/i,
    );
    expect(help).toMatch(
      /with a rate-limited primary and no usable fallback, it starts on the primary/i,
    );
  }
  const docs = (
    await readFile(new URL("../docs/reference/batch.md", import.meta.url), "utf8")
  ).replace(/\s+/g, " ");
  expect(docs).toMatch(/rate-limit turn with `quotaResetAt`/);
  expect(docs).toMatch(/For a refusal, a missing or refused fallback/);
});

// Usefulness: help names the install, uninstall, test-slot, and role flags that their parsers accept (#1783).
test("help names the supported install, uninstall, test-slot, and role flags", () => {
  const help = render(printHelp);
  const installBlock = help.slice(
    help.indexOf("agent-loop install"),
    help.indexOf("agent-loop test-slot"),
  );
  expect(installBlock.match(/-y, --dry-run, and --verbose/g)).toHaveLength(2);
  const uninstallBlock = help.slice(
    help.indexOf("agent-loop uninstall"),
    help.indexOf("agent-loop test-slot"),
  );
  expect(uninstallBlock).toContain("--harness <list>");
  expect(help).toContain("-- <executable> <arg> [<arg>...]");
  expect(sectionFlags(help, "Role flags")).toContain("--verbose");
});

// Usefulness: verifies the headless and role help name the report format and its json default.
test("headless and role help show the report format default", async () => {
  const headless = render(printHelp);
  const roleHelp = await renderRoleHelp();
  for (const help of [headless, roleHelp]) {
    expect(help).toContain("--report-format json");
    expect(help).toMatch(/default:? json/i);
    expect(help).not.toMatch(/default:? markdown/i);
  }
  const optionsHelp = headless.slice(headless.indexOf("\nOptions:"));
  expect(optionsHelp).toContain("--report-format json");
  expect(optionsHelp).toMatch(/default:? json/i);
  expect(optionsHelp).not.toMatch(/default:? markdown/i);
  expect(roleHelp).toContain("Init option: --report-format json (default json).");
});

// Usefulness: acceptance #2280 — the top-level help names the body-lock append mode beside the
// command form, so an operator who reads only `agent-loop --help` finds it.
test("the top-level help mentions the body-lock append mode", () => {
  const help = render(printHelp).replace(/\s+/g, " ");
  expect(help).toMatch(/agent-loop body-lock/);
  expect(help).toMatch(/--append <line>/);
  expect(help).toMatch(/--append-file <path>/);
  expect(help).toMatch(/line with shell characters/i);
  expect(help).toMatch(/is the safe input/i);
  expect(help).toMatch(/append mode/i);
});

// Usefulness: acceptance #2723 — the top-level help names the body-lock read and replace forms.
test("the top-level help mentions the body-lock read and replace forms", () => {
  const help = render(printHelp).replace(/\s+/g, " ");
  expect(help).toMatch(/--read <file>/);
  expect(help).toMatch(/--replace <first file> <edited file>/);
  expect(help).toMatch(/read form/i);
  expect(help).toMatch(/replace form/i);
});

// Usefulness: issue #2335 review — help shows the literal backslash-r text its body-diff entry documents.
test("the top-level help shows the literal \\r text for body-diff", () => {
  const help = render(printHelp);
  expect(help).toContain("\\r");
  expect(help).not.toContain("\r");
});
