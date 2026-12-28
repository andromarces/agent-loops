import { mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import {
  capList,
  capLocalFileChanges,
  capLocalFiles,
  isPrioritySharedGitItem,
  limitCheckpointReport,
  limitChildRaw,
  limitChildReport,
  operatorSizeRefusal,
  EXCERPT_CUT_MARK,
  MAX_CHILD_BYTES,
  MAX_OPERATOR_BYTES,
  utf8Bytes,
  writeExcerptFile,
} from "../../src/lib/limits.mjs";
import { escapeLineSeparators } from "../../src/prompts/escape.mjs";
import { checkpointBlock } from "../../src/prompts/rules.mjs";
import { MutationError, mutationPathsForRecord } from "../../src/lib/snapshot.mjs";
import { removePath } from "../fs-helpers.mjs";

const roots = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "limits-"));
  roots.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of roots.splice(0)) await removePath(dir);
});

// Usefulness: operator refusal names field, UTF-8 size, and limit without quoting text.
test("operator size checks count UTF-8 bytes and stay quiet about the text", () => {
  const text = "é".repeat(32_769);
  expect(text.length).toBeLessThan(MAX_OPERATOR_BYTES);
  expect(operatorSizeRefusal("--task", "a".repeat(65_536))).toBeNull();
  const refusal = operatorSizeRefusal("--task", text);
  expect(refusal).toContain("--task");
  expect(refusal).toContain("65538");
  expect(refusal).toContain("65536");
  expect(refusal).not.toContain("é");
});

// Usefulness: lists stay identical at 20 entries and carry a count only when cut at 21.
test("list caps keep 20 entries and add a count only when cut", () => {
  const twenty = Array.from({ length: 20 }, (_, index) => `item-${String(index).padStart(2, "0")}`);
  expect(capList(twenty)).toEqual({ values: twenty, count: null });
  const { values, count } = capList([...twenty, "item-20"]);
  expect(count).toBe(21);
  expect(values).toHaveLength(20);
  const gitItems = [
    ...Array.from({ length: 20 }, (_, index) => `remote.r${index}`),
    "user.name",
    "commit.gpgsign",
  ];
  const capped = capList(gitItems, isPrioritySharedGitItem);
  expect(capped.count).toBe(22);
  expect(capped.values.slice(0, 2)).toEqual(["user.name", "commit.gpgsign"]);
  expect(isPrioritySharedGitItem("core.hooksPath")).toBe(true);
  const files = capLocalFiles({
    copied: [],
    existing: twenty,
    skipped: [...twenty, "extra"],
  });
  expect(files.existing).toHaveLength(20);
  expect(files).not.toHaveProperty("existingCount");
  expect(files.skipped).toHaveLength(20);
  expect(files.skippedCount).toBe(21);
  expect(files).not.toHaveProperty("copiedCount");
});

// Usefulness: unknown localFilesDiffer entries come first when a later list is cut.
test("localFilesDiffer cap keeps unknown entries first and counts all", () => {
  const changes = Array.from({ length: 21 }, (_, index) => ({
    path: `f${String(index).padStart(2, "0")}`,
    changed: index === 20 ? "unknown" : "source",
  }));
  const capped = capLocalFileChanges(changes);
  expect(capped.count).toBe(21);
  expect(capped.values).toHaveLength(20);
  expect(capped.values[0]).toEqual({ path: "f20", changed: "unknown" });
});

// Usefulness: a MutationError names 20 paths and the total while err.paths stays complete.
test("MutationError caps its message paths and keeps the full paths list", () => {
  const paths = Array.from({ length: 21 }, (_, index) => `p${index}`);
  const error = new MutationError("reviewer", paths);
  expect(error.message).toContain("21 paths total");
  expect(error.message).not.toContain("p20");
  expect(error.paths).toEqual(paths);
  const short = new MutationError("reviewer", ["a"]);
  expect(short.message).toBe("Mutation detected during reviewer turn: a");
});

// Usefulness: a raw payload under the limit stays byte-identical and writes no file.
test("raw child text under the limit stays unchanged with no excerpt", async () => {
  const dir = await tempDir();
  const text = "x".repeat(MAX_CHILD_BYTES);
  const result = await limitChildRaw({
    text,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(result.text).toBe(text);
  expect(result.excerpt).toBeNull();
});

// Usefulness: raw text that fits after redaction sends the whole redacted text with no file.
test("raw child text fits after redaction without an excerpt", async () => {
  const dir = await tempDir();
  const secret = "S".repeat(200);
  process.env.AGENT_LOOP_TEST_SECRET_VALUE = secret;
  try {
    const text = `${"x".repeat(16_200)}${secret}`;
    const result = await limitChildRaw({
      text,
      writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
    });
    expect(result.excerpt).toBeNull();
    expect(result.text).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
    expect(result.text).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_TEST_SECRET_VALUE;
  }
});

// Usefulness: oversized raw text is cut safely, redacted, and written whole to a file.
test("oversized raw text yields a safe excerpt and a full redacted file", async () => {
  const dir = await tempDir();
  const secret = "Z".repeat(40);
  process.env.AGENT_LOOP_TEST_SECRET_VALUE = secret;
  try {
    const text = `${"a".repeat(16_000)}${"😀".repeat(2000)}${secret}`;
    const result = await limitChildRaw({
      text,
      writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
    });
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(MAX_CHILD_BYTES);
    expect(result.excerpt.path).toBeTruthy();
    expect(result.excerpt.bytes).toBeGreaterThan(MAX_CHILD_BYTES);
    const fileText = await readFile(result.excerpt.path, "utf8");
    expect(Buffer.byteLength(fileText, "utf8")).toBe(result.excerpt.bytes);
    expect(fileText).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
    expect(fileText).not.toContain(secret);
    // No lone surrogate from the cut.
    expect(result.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  } finally {
    delete process.env.AGENT_LOOP_TEST_SECRET_VALUE;
  }
});

// Usefulness: a cut never splits a redaction marker at the boundary.
test("raw excerpt cut keeps a redaction marker whole", async () => {
  const marker = "[redacted:AGENT_LOOP_TEST_SECRET_VALUE]";
  const pad = MAX_CHILD_BYTES - utf8Bytes(EXCERPT_CUT_MARK) - 10;
  const text = `${"a".repeat(pad)}${marker}${"b".repeat(100)}`;
  const plan = await limitChildRaw({ text });
  expect(plan.text.length).toBeGreaterThan(0);
  expect(plan.text).not.toContain("[redacted:");
  expect(plan.text.endsWith(EXCERPT_CUT_MARK)).toBe(true);
});

// Usefulness: a report under the limit is byte-identical and carries no excerpt field.
test("report under the limit stays byte-identical", async () => {
  const dir = await tempDir();
  const report = {
    conclusion: "done",
    why: "because",
    blockers: "none",
    checks: "ok",
    notes: null,
    deferred: null,
  };
  const before = JSON.stringify(report);
  const result = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(JSON.stringify(result.report)).toBe(before);
  expect(result.excerpt).toBeNull();
});

// Usefulness: an oversized report becomes a valid field-preserving excerpt with full file.
test("oversized report keeps keys, fits the limit, and writes redacted full text", async () => {
  const dir = await tempDir();
  const secret = "Q".repeat(40);
  process.env.AGENT_LOOP_TEST_SECRET_VALUE = secret;
  try {
    const report = {
      conclusion: "c".repeat(100),
      why: `w${secret}${"x".repeat(20_000)}`,
      blockers: "none",
      checks: "ran",
      notes: "n".repeat(50),
      deferred: "later",
    };
    const result = await limitChildReport({
      report,
      writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
    });
    const json = JSON.stringify(result.report);
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(MAX_CHILD_BYTES);
    expect(Object.keys(result.report)).toEqual(Object.keys(report));
    expect(result.report.blockers).toBe("none");
    expect(result.report.deferred).toBe("later");
    expect(result.report.conclusion).toBe(report.conclusion);
    expect(result.report.why).toContain("excerpt cut");
    expect(result.excerpt.path).toBeTruthy();
    const fileText = await readFile(result.excerpt.path, "utf8");
    expect(JSON.parse(fileText).why).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
    expect(fileText).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_TEST_SECRET_VALUE;
  }
});

// Usefulness: blockers and deferred shorten only after more than 20,000 other text bytes.
test("report excerpt shortens blockers only after other fields cannot free enough space", async () => {
  const dir = await tempDir();
  const big = "x".repeat(20_000);
  const blockers = "b".repeat(15_000);
  const report = {
    conclusion: "c".repeat(100),
    why: big,
    blockers,
    checks: "ran",
    notes: "n",
    deferred: "later",
  };
  const result = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(Buffer.byteLength(JSON.stringify(result.report), "utf8")).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  expect(result.report.blockers).toBe(blockers);
  expect(result.report.why).toContain("excerpt cut");
  expect(result.report.conclusion).toBe(report.conclusion);
});

// Usefulness: an equal text writes no second file while a differing file is replaced.
test("excerpt file writes once per digest and replaces differing content", async () => {
  const dir = await tempDir();
  const first = await writeExcerptFile({ dir, role: "worker", kind: "report", text: "same" });
  expect(first.path).toBeTruthy();
  const past = new Date(1_000_000);
  await utimes(first.path, past, past);
  const second = await writeExcerptFile({ dir, role: "worker", kind: "report", text: "same" });
  expect(second.path).toBe(first.path);
  expect((await stat(first.path)).mtimeMs).toBe(past.getTime());
  await writeFile(first.path, "tampered");
  const third = await writeExcerptFile({ dir, role: "worker", kind: "report", text: "same" });
  expect(await readFile(third.path, "utf8")).toBe("same");
});

// Usefulness: capSharedGitField adds a count only when cut and keeps priority keys first.
test("sharedGitChanged payload cap keeps priority keys and count only when cut", async () => {
  const { capSharedGitField } = await import("../../src/lib/limits.mjs");
  const short = { role: "worker", sharedGitChanged: ["remote.origin"] };
  expect(capSharedGitField(short)).toBe(short);
  const items = [
    ...Array.from({ length: 20 }, (_, index) => `remote.r${index}`),
    "core.worktree",
    "user.name",
  ];
  const capped = capSharedGitField({ sharedGitChanged: items });
  expect(capped.sharedGitChanged).toHaveLength(20);
  expect(capped.sharedGitChanged.slice(0, 2)).toEqual(["core.worktree", "user.name"]);
  expect(capped.sharedGitChangedCount).toBe(22);
});

// Usefulness: acceptance (ADR 0391) — quote-heavy report keeps a useful head at a shared cap.
test("report excerpt keeps a useful head for quote-heavy fields", async () => {
  const dir = await tempDir();
  const report = {
    conclusion: "done",
    why: `"`.repeat(17_000),
    blockers: "none",
    checks: "ran",
    notes: "n",
    deferred: "later",
  };
  const result = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(Buffer.byteLength(JSON.stringify(result.report), "utf8")).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  expect(result.report.why.endsWith(EXCERPT_CUT_MARK)).toBe(true);
  expect(result.report.why.length).toBeGreaterThan(1000);
  expect(result.report.why).toContain('"');
});

// Usefulness: acceptance (ADR 0391) — the shared cap cuts both long fields and keeps heads.
test("report excerpt shrinks the longest fields together and keeps both heads", async () => {
  const dir = await tempDir();
  const conclusion = "c".repeat(20_000);
  const checks = "k".repeat(19_000);
  const report = {
    conclusion,
    why: "ok",
    blockers: "none",
    checks,
    notes: "n",
    deferred: "later",
  };
  const result = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(Buffer.byteLength(JSON.stringify(result.report), "utf8")).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  expect(result.report.conclusion).toContain("c".repeat(1000));
  expect(result.report.conclusion.endsWith(EXCERPT_CUT_MARK)).toBe(true);
  expect(result.report.checks).toContain("k".repeat(1000));
  expect(result.report.checks.endsWith(EXCERPT_CUT_MARK)).toBe(true);
  expect(result.report.blockers).toBe("none");
});

// Usefulness: acceptance (ADR 0391) — the excerpt descriptor states the text is an excerpt.
test("excerpt descriptors state the excerpt and the file state", async () => {
  const text = "x".repeat(MAX_CHILD_BYTES + 100);
  const withFile = await limitChildRaw({ text, writeExcerpt: null });
  expect(withFile.excerpt.note).toBe("raw is an excerpt. No file holds the full redacted text.");
  const dir = await tempDir();
  const saved = await limitChildRaw({
    text,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(saved.excerpt.note).toBe(
    "raw is an excerpt. The file at path holds the full redacted text.",
  );
  expect(saved.excerpt.path.split(/[\\/]/).at(-1)).toMatch(/^worker-raw-[0-9a-f]{16}\.txt$/);
});

// Usefulness: acceptance (ADR 0391) — report and checkpoint measure escaped rendered bytes.
test("rendered report and checkpoint count escaped line separators at the limit", async () => {
  const dir = await tempDir();
  const base = {
    conclusion: "done",
    why: "",
    blockers: "none",
    checks: "ran",
    notes: "n",
    deferred: "later",
  };
  const overhead = utf8Bytes(JSON.stringify(base));
  const pad = "x".repeat(MAX_CHILD_BYTES - overhead - utf8Bytes("\u2028"));
  const report = { ...base, why: `${pad}\u2028` };
  expect(utf8Bytes(JSON.stringify(report))).toBe(MAX_CHILD_BYTES);
  expect(utf8Bytes(escapeLineSeparators(JSON.stringify(report)))).toBeGreaterThan(MAX_CHILD_BYTES);
  const saved = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(saved.excerpt.path).toBeTruthy();
  expect(utf8Bytes(escapeLineSeparators(JSON.stringify(saved.report)))).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  const fileText = await readFile(saved.excerpt.path, "utf8");
  expect(fileText).toContain("\\u2028");
  expect(JSON.parse(fileText).why.endsWith("\u2028")).toBe(true);
  expect(saved.excerpt.bytes).toBe(utf8Bytes(fileText));

  const smallCheckpoint = {
    lastReport: { conclusion: "c", blockers: "b\u2028", deferred: null },
    stepsUsed: 1,
    maxSteps: 5,
    workTree: null,
  };
  const renderedBlock = checkpointBlock(smallCheckpoint);
  expect(renderedBlock).toBe(`Context checkpoint, supplied by the runtime:
The previous session reached its context limit.
Its last report, step counts, and work tree state are below.
Continue the task in this new session.
{"lastReport":{"conclusion":"c","blockers":"b\u2028","deferred":null},"stepsUsed":1,"maxSteps":5,"workTree":null}

`);

  const checkpointBase = { conclusion: "c", blockers: "", deferred: null };
  const checkpointOverhead = utf8Bytes(JSON.stringify(checkpointBase));
  const checkpointPad = "b".repeat(MAX_CHILD_BYTES - checkpointOverhead - utf8Bytes("\u2028"));
  const checkpointReport = { ...checkpointBase, blockers: `${checkpointPad}\u2028` };
  expect(utf8Bytes(JSON.stringify(checkpointReport))).toBe(MAX_CHILD_BYTES);
  expect(utf8Bytes(escapeLineSeparators(JSON.stringify(checkpointReport)))).toBeGreaterThan(
    MAX_CHILD_BYTES,
  );
  const limitedCheckpoint = await limitCheckpointReport({
    report: checkpointReport,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(limitedCheckpoint.excerpt.path).toBeTruthy();
  expect(
    utf8Bytes(escapeLineSeparators(JSON.stringify(limitedCheckpoint.report))),
  ).toBeLessThanOrEqual(MAX_CHILD_BYTES);
});

// Usefulness: acceptance (ADR 0391) — a text full of separators is excerpted safely.
test("report and raw excerpt cut with text full of line separators", async () => {
  const dir = await tempDir();
  const separators = "\u2028".repeat(5000);
  const report = {
    conclusion: "done",
    why: separators,
    blockers: "none",
    checks: "ran",
    notes: "n",
    deferred: "later",
  };
  const saved = await limitChildReport({
    report,
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(saved.excerpt.path).toBeTruthy();
  expect(utf8Bytes(escapeLineSeparators(JSON.stringify(saved.report)))).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  const fileText = await readFile(saved.excerpt.path, "utf8");
  expect(JSON.parse(fileText)).toBeTruthy();
  const checkpoint = await limitChildReport({
    report: { conclusion: "c", why: "ok", blockers: separators, deferred: null },
    kind: "lastReport",
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(utf8Bytes(escapeLineSeparators(JSON.stringify(checkpoint.report)))).toBeLessThanOrEqual(
    MAX_CHILD_BYTES,
  );
  expect(JSON.parse(await readFile(checkpoint.excerpt.path, "utf8")).blockers.length).toBe(5000);
  const raw = await limitChildRaw({
    text: "\u2028".repeat(6000),
    writeExcerpt: (kind, full) => writeExcerptFile({ dir, role: "worker", kind, text: full }),
  });
  expect(utf8Bytes(raw.text)).toBeLessThanOrEqual(MAX_CHILD_BYTES);
  expect(raw.text.endsWith(EXCERPT_CUT_MARK)).toBe(true);
  const rawBody = raw.text.slice(0, -EXCERPT_CUT_MARK.length);
  expect(rawBody).toBe("\u2028".repeat(rawBody.length));
});

// Usefulness: acceptance (ADR 0391) — writeExcerptFile refuses a link or non-directory entry.
test("excerpt file refuses a link or non-directory excerpt directory", async () => {
  const root = await tempDir();
  const fileDir = join(root, "file");
  await writeFile(fileDir, "not a directory");
  const fileResult = await writeExcerptFile({
    dir: fileDir,
    role: "worker",
    kind: "raw",
    text: "a",
  });
  expect(fileResult).toBeNull();
  const realDir = join(root, "real");
  await writeExcerptFile({ dir: realDir, role: "worker", kind: "raw", text: "seed" });
  const linkDir = join(root, "link");
  const { symlink } = await import("node:fs/promises");
  await symlink(realDir, linkDir);
  const linkResult = await writeExcerptFile({
    dir: linkDir,
    role: "worker",
    kind: "raw",
    text: "b",
  });
  expect(linkResult).toBeNull();
});

// Usefulness: acceptance (ADR 0391) — mutation paths are redacted and never deduplicated.
test("mutation path records redact each path and keep one entry per raw path", () => {
  const paths = [
    ...Array.from({ length: 20 }, (_, index) => `f${index}.txt`),
    "https://raw.githubusercontent.com/a/b?token=one",
    "https://raw.githubusercontent.com/a/b?token=two",
  ];
  const redacted = mutationPathsForRecord(new MutationError("reviewer", paths));
  expect(redacted).toHaveLength(22);
  expect(redacted.slice(-2)).toEqual([
    "https://raw.githubusercontent.com/a/b?token=[redacted:token]",
    "https://raw.githubusercontent.com/a/b?token=[redacted:token]",
  ]);
  expect(mutationPathsForRecord(new MutationError("reviewer", ["a.txt"]))).toBeNull();
});
