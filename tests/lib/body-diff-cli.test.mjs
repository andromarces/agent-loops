import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { runBodyDiff } from "../../src/lib/body-diff-cli.mjs";

const dirs = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

async function runCase(firstText, editedText) {
  vi.restoreAllMocks();
  const cwd = await trackedTempDir("body-diff-", dirs);
  const first = join(cwd, "first.txt");
  const edited = join(cwd, "edited.txt");
  await writeFile(first, firstText, "latin1");
  await writeFile(edited, editedText, "latin1");
  const output = [];
  const errors = [];
  vi.spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  const code = await runBodyDiff([first, edited]);
  return { output, errors, code };
}

// Usefulness: the body-diff subcommand keeps the exact output and exit code of the removed inline script.
test("the body-diff subcommand reports equal files with no output and exit 0", async () => {
  const result = await runCase("a\n", "a\n");
  expect(result).toEqual({ output: [], errors: [], code: 0 });
});

// Usefulness: the body-diff subcommand prints inserted, empty, and replaced lines with the exact inline-script format.
test("the body-diff subcommand prints changed lines and exits 1", async () => {
  const inserted = await runCase("a\nb\n", "a\nc\nb\n");
  expect(inserted).toEqual({ output: ['+"c\\n"'], errors: [], code: 1 });
  const empty = await runCase("", "first\n");
  expect(empty).toEqual({ output: ['+"first\\n"'], errors: [], code: 1 });
  const replaced = await runCase("a\n", "b\n");
  expect(replaced).toEqual({ output: ['-"a\\n"', '+"b\\n"'], errors: [], code: 1 });
});

// Usefulness: issue #2397 — separate changes print only removed and added lines, in file order, with equal lines between them omitted.
test("the body-diff subcommand prints only changed lines for separate changes", async () => {
  const result = await runCase(
    "title\nalpha\nkeep one\nkeep two\nbeta\nend\n",
    "title\nALPHA\nkeep one\nkeep two\nBETA\ninserted\nend\n",
  );
  expect(result).toEqual({
    output: ['-"alpha\\n"', '+"ALPHA\\n"', '-"beta\\n"', '+"BETA\\n"', '+"inserted\\n"'],
    errors: [],
    code: 1,
  });
});

// Usefulness: issue #2397 — an unchanged repeated line near changes stays silent rather than printing as removed and added.
test("the body-diff subcommand leaves an unchanged repeated line near changes out of the output", async () => {
  const result = await runCase(
    "top\nsame\nsame\nold\nbottom\nend\n",
    "top\nnew\nsame\nsame\nchanged\nbottom\nend\n",
  );
  expect(result).toEqual({
    output: ['+"new\\n"', '-"old\\n"', '+"changed\\n"'],
    errors: [],
    code: 1,
  });
});

// Usefulness: issue #2397 review — a span above the line bound prints every removed line then every added line, including equal lines, without the quadratic diff trace.
test("the body-diff subcommand prints the whole span above the line bound", async () => {
  const middleLines = Array(2047).fill("same");
  const firstLines = ["old start", ...middleLines, "old end"];
  const editedLines = ["new start", ...middleLines, "new end"];
  const started = Date.now();
  const result = await runCase(firstLines.join("\n") + "\n", editedLines.join("\n") + "\n");
  const elapsed = Date.now() - started;
  expect(result).toEqual({
    output: [
      ...firstLines.map((line) => `-${JSON.stringify(line + "\n")}`),
      ...editedLines.map((line) => `+${JSON.stringify(line + "\n")}`),
    ],
    errors: [],
    code: 1,
  });
  expect(elapsed).toBeLessThan(2000);
});

// Usefulness: the body-diff subcommand shows carriage returns as visible escape text and reports a CRLF-only change.
test("the body-diff subcommand shows a CRLF change with visible escapes", async () => {
  const result = await runCase("a\r\nb\r\n", "a\nb\n");
  expect(result).toEqual({
    output: ['-"a\\r\\n"', '-"b\\r\\n"', '+"a\\n"', '+"b\\n"'],
    errors: [],
    code: 1,
  });
});

// Usefulness: a wrong argument count in body-diff returns 64 with a usage message and writes no comparison output.
test("body-diff refuses a wrong argument count with exit 64", async () => {
  const errors = [];
  const output = [];
  vi.spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  for (const argv of [[], ["only-one"], ["a", "b", "c"]]) {
    const code = await runBodyDiff(argv);
    expect(code, argv.join(" ")).toBe(64);
  }
  expect(errors).toHaveLength(3);
  for (const line of errors) {
    expect(line).toContain("body-diff needs exactly two files: <first file> <edited file>.");
  }
  expect(output).toEqual([]);
});

// Usefulness: an unreadable file in body-diff returns 1 with the file name in a message and no comparison output.
test("body-diff reports an unreadable file with exit 1", async () => {
  const cwd = await trackedTempDir("body-diff-missing-", dirs);
  const missing = join(cwd, "missing.txt");
  const errors = [];
  const output = [];
  vi.spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  const code = await runBodyDiff([missing, missing]);
  expect(code).toBe(1);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("body-diff cannot read");
  expect(errors[0]).toContain(missing);
  expect(output).toEqual([]);
});
