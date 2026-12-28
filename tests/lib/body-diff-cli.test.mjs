import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { compareBodyTexts, runBodyDiff } from "../../src/lib/body-diff-cli.mjs";

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));

const dirs = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

// Collects the bytes that reach stdout, from `process.stdout.write` and from `console.log`, and
// the lines of `console.error`.
function capture() {
  const chunks = [];
  const errors = [];
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk, encoding, callback) => {
      chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8"));
      (typeof encoding === "function" ? encoding : callback)?.();
      return true;
    });
  vi.spyOn(console, "log").mockImplementation((line) => chunks.push(Buffer.from(`${line}\n`)));
  vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  const bytes = () => Buffer.concat(chunks);
  // The printed lines. Text after the last line ending stays as an extra item.
  const output = () => {
    const lines = bytes().toString("utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    else lines.push("<no final line ending>");
    return lines;
  };
  return { write, errors, bytes, output };
}

async function writeCase(firstText, editedText) {
  const cwd = await trackedTempDir("body-diff-", dirs);
  const first = join(cwd, "first.txt");
  const edited = join(cwd, "edited.txt");
  await writeFile(first, firstText, "latin1");
  await writeFile(edited, editedText, "latin1");
  return [first, edited];
}

async function runCase(firstText, editedText) {
  vi.restoreAllMocks();
  const files = await writeCase(firstText, editedText);
  const captured = capture();
  const code = await runBodyDiff(files);
  return { output: captured.output(), errors: captured.errors, code };
}

/** Runs `runBodyDiff` and returns the exact stdout bytes and the exit code. */
async function runBytes(firstText, editedText) {
  vi.restoreAllMocks();
  const files = await writeCase(firstText, editedText);
  const captured = capture();
  const code = await runBodyDiff(files);
  return { bytes: captured.bytes(), code };
}

// Usefulness: the body-diff subcommand keeps the exact output and exit code of the removed inline script.
test("the body-diff subcommand reports equal files with no output and exit 0", async () => {
  const result = await runCase("a\n", "a\n");
  expect(result).toEqual({ output: [], errors: [], code: 0 });
  expect(process.stdout.write).not.toHaveBeenCalled();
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
  const result = await runCase(firstLines.join("\n") + "\n", editedLines.join("\n") + "\n");
  expect(result).toEqual({
    output: [
      ...firstLines.map((line) => `-${JSON.stringify(line + "\n")}`),
      ...editedLines.map((line) => `+${JSON.stringify(line + "\n")}`),
    ],
    errors: [],
    code: 1,
  });
});

// Usefulness: the body-diff subcommand shows carriage returns as visible escape text and reports a CRLF-only change.
// Usefulness: issue #2581 — ASCII output keeps its exact bytes, which the line-split comparisons do not assert.
test("the body-diff subcommand shows a CRLF change with visible escapes", async () => {
  const result = await runCase("a\r\nb\r\n", "a\nb\n");
  expect(result).toEqual({
    output: ['-"a\\r\\n"', '-"b\\r\\n"', '+"a\\n"', '+"b\\n"'],
    errors: [],
    code: 1,
  });
  const exact = await runBytes("a\r\n", "a\n");
  expect(exact.bytes).toEqual(Buffer.from('-"a\\r\\n"\n+"a\\n"\n'));
});

// Usefulness: a wrong argument count in body-diff returns 64 with a usage message and writes no comparison output.
test("body-diff refuses a wrong argument count with exit 64", async () => {
  const { errors, output } = capture();
  for (const argv of [[], ["only-one"], ["a", "b", "c"]]) {
    const code = await runBodyDiff(argv);
    expect(code, argv.join(" ")).toBe(64);
  }
  expect(errors).toHaveLength(3);
  for (const line of errors) {
    expect(line).toContain("body-diff needs exactly two files: <first file> <edited file>.");
  }
  expect(output()).toEqual([]);
});

// Usefulness: an unreadable file in body-diff returns 1 with the file name in a message and no comparison output.
test("body-diff reports an unreadable file with exit 1", async () => {
  const cwd = await trackedTempDir("body-diff-missing-", dirs);
  const missing = join(cwd, "missing.txt");
  const { errors, output } = capture();
  const code = await runBodyDiff([missing, missing]);
  expect(code).toBe(1);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("body-diff cannot read");
  expect(errors[0]).toContain(missing);
  expect(output()).toEqual([]);
});

// Usefulness: issue #2581 — a changed line prints the UTF-8 bytes that the file holds; the other tests use ASCII only.
test("the body-diff subcommand prints a non-ASCII changed line as the file bytes", async () => {
  const result = await runBytes(Buffer.from("café x\n"), Buffer.from("café y\n"));
  expect(result.bytes).toEqual(Buffer.from('-"café x\\n"\n+"café y\\n"\n'));
  expect(result.code).toBe(1);
});

// Usefulness: issue #2581 — the path above the line bound prints the file bytes too; it is a separate print path from the diff.
test("the body-diff subcommand prints non-ASCII lines above the line bound as the file bytes", async () => {
  const middle = Array(2047).fill("same é");
  const firstLines = ["old é", ...middle, "old end"];
  const editedLines = ["new é", ...middle, "new end"];
  const result = await runBytes(
    Buffer.from(firstLines.join("\n") + "\n"),
    Buffer.from(editedLines.join("\n") + "\n"),
  );
  const printed = (sign, lines) => lines.map((line) => `${sign}${JSON.stringify(`${line}\n`)}\n`);
  expect(result.bytes).toEqual(
    Buffer.from([...printed("-", firstLines), ...printed("+", editedLines)].join("")),
  );
  expect(result.code).toBe(1);
});

// Usefulness: acceptance #2723 — a signal-ended print wait resolves printed false and leaks no listener.
test("compareBodyTexts reports printed false when a signal ends the wait", async () => {
  const controller = new AbortController();
  let writeCallback = null;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    writeCallback = typeof encoding === "function" ? encoding : callback;
    return false;
  });
  const listeners = process.stdout.listenerCount("error");
  const pending = compareBodyTexts("a\n", "b\n", controller.signal);
  controller.abort();
  const result = await pending;
  expect(result).toEqual({ code: 1, printed: false });
  const failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  expect(() => {
    writeCallback?.(failure);
    process.stdout.emit("error", failure);
  }).not.toThrow();
  await new Promise((resolve) => setImmediate(resolve));
  expect(process.stdout.listenerCount("error")).toBe(listeners);
});

// Usefulness: issue #2581 — a failed write keeps the exit code, throws nothing, and leaves no stdout listener; a process run cannot observe the listener.
test("body-diff ignores a failed stdout write and removes its error listener", async () => {
  const files = await writeCase("a\n", "b\n");
  const listeners = process.stdout.listenerCount("error");
  const errors = [];
  vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk, encoding, callback) => {
      const failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      process.nextTick(() => {
        callback(failure);
        process.stdout.emit("error", failure);
      });
      return false;
    });
  for (let run = 0; run < 2; run++) expect(await runBodyDiff(files)).toBe(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(errors).toEqual([]);
  expect(process.stdout.listenerCount("error")).toBe(listeners);
});

/** Starts the CLI `body-diff` on two lines of 2 MB each, far more than a pipe buffers. */
async function spawnLargeDiff() {
  const [first, edited] = [`é ${"x".repeat(2_000_000)}\n`, `é ${"y".repeat(2_000_000)}\n`];
  const files = await writeCase(Buffer.from(first), Buffer.from(edited));
  const child = spawn(process.execPath, [CLI, "body-diff", ...files], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr: Buffer.concat(stderr).toString("utf8") }));
  });
  const expected = Buffer.from(`-${JSON.stringify(first)}\n+${JSON.stringify(edited)}\n`);
  return { child, closed, expected };
}

// Behavior: the whole output reaches a slow pipe reader before the process ends. It needs a
// process, because only a process can end with stdout bytes still queued.
// Usefulness: issue #2581 — a large non-ASCII diff arrives complete through the CLI; in-process writes have no pipe.
test("the body-diff CLI delivers a large diff to a slow reader", async () => {
  const { child, closed, expected } = await spawnLargeDiff();
  const chunks = [];
  for await (const chunk of child.stdout) {
    chunks.push(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(await closed).toEqual({ code: 1, stderr: "" });
  expect(Buffer.concat(chunks).equals(expected)).toBe(true);
});

// Behavior: a reader that closes the pipe early leaves exit 1 and an empty stderr. It needs a
// process, because only a process crashes on an unhandled stdout error.
// Usefulness: issue #2581 — a real closed pipe raises no unhandled error; the mocked write cannot show the platform error path.
test("the body-diff CLI exits 1 without a message when the reader closes the pipe", async () => {
  const { child, closed } = await spawnLargeDiff();
  child.stdout.once("data", () => child.stdout.destroy());
  expect(await closed).toEqual({ code: 1, stderr: "" });
});
