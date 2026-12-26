import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { expect, test } from "vite-plus/test";
import { exists, removePath } from "../fs-helpers.mjs";

const docPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../docs/orchestrator/target-outside-git.md",
);

/** The bash block that holds `marker`, without the fence. */
function bashBlockAfter(text, marker) {
  const start = text.indexOf(marker);
  expect(start, `no text holds: ${marker}`).toBeGreaterThanOrEqual(0);
  const open = text.lastIndexOf("```bash", start);
  expect(open, `no bash block before: ${marker}`).toBeGreaterThanOrEqual(0);
  const body = open + "```bash".length;
  const end = text.indexOf("```", body);
  expect(end, `no closing fence after: ${marker}`).toBeGreaterThan(body);
  return text.slice(body, end).trim();
}

const isWindows = process.platform === "win32";
const hasBash = await execa("bash", ["-c", "exit 0"], { reject: false }).then(
  (run) => !run.failed,
  () => false,
);

/** A `git fast-import` data command that holds `text`. */
const data = (text) => `data ${Buffer.byteLength(text)}\n${text}`;

// Usefulness: verifies the copy-back keeps a modified target's mode, gives an added target the
// reviewed executable mode or the umask default, removes a deleted target, and that the delivery
// check rejects a wrong executable bit, a remaining deleted target, an unreadable reviewed
// revision, or a mistyped path (issue #1576). No other test runs the documented blocks, so a
// regression in their handling or in the check would reach an operator's target.
test.skipIf(!hasBash)(
  "the copy-back delivers modified, added, and deleted targets and the delivery check rejects a wrong state",
  async () => {
    const doc = await readFile(docPath, "utf8");
    const copyBack = bashBlockAfter(doc, 'REPO="<throwaway repository>"');
    const delivery = bashBlockAfter(doc, 'MODE=$(git -C "<throwaway repository>" ls-tree');

    const base = await mkdtemp(join(tmpdir(), "target-outside-git-"));
    try {
      await execa("git", ["init", "-q", "repo"], { cwd: base });
      const configPath = join(base, "repo", ".git", "config");
      await writeFile(
        configPath,
        `${await readFile(configPath, "utf8")}[core]\n\tautocrlf = false\n`,
      );
      await writeFile(join(base, "repo", ".git", "info", "attributes"), "* -text\n");

      const before = {
        modified: "modified before\n",
        modifiedExec: "exec before\n",
        deleted: "deleted before\n",
      };
      const after = {
        modified: "modified after\n",
        modifiedExec: "exec after\n",
        addedExec: "added exec\n",
        addedPlain: "added plain\n",
      };
      const committer = "committer Tester <test@example.com> 1700000000 +0000\n";
      const stream = [
        `blob\nmark :1\n${data(before.modified)}`,
        `blob\nmark :2\n${data(before.modifiedExec)}`,
        `blob\nmark :3\n${data(before.deleted)}`,
        `commit refs/heads/run\nmark :4\n${committer}${data("import\n")}`,
        "M 100644 :1 modified.txt\n",
        "M 100755 :2 modified-exec.txt\n",
        "M 100644 :3 deleted.txt\n",
        `commit refs/heads/run\nmark :5\n${committer}${data("reviewed\n")}from :4\n`,
        `M 100644 inline modified.txt\n${data(after.modified)}`,
        `M 100755 inline modified-exec.txt\n${data(after.modifiedExec)}`,
        `M 100755 inline sub/added-exec.txt\n${data(after.addedExec)}`,
        `M 100644 inline sub/added-plain.txt\n${data(after.addedPlain)}`,
        "D deleted.txt\n",
        ...[1, 2, 3, 4, 5].map((mark) => `get-mark :${mark}\n`),
      ].join("");
      // The limit of 0 keeps the objects in a pack, so no `unpack-objects` child starts.
      const imported = await execa(
        "git",
        ["-C", "repo", "-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"],
        { cwd: base, input: stream },
      );
      const [original, originalExec, originalDeleted, importCommit, reviewed] = imported.stdout
        .trim()
        .split("\n");

      await writeFile(join(base, "modified.txt"), before.modified);
      await chmod(join(base, "modified.txt"), 0o640);
      await writeFile(join(base, "modified-exec.txt"), before.modifiedExec);
      if (!isWindows) await chmod(join(base, "modified-exec.txt"), 0o755);
      await writeFile(join(base, "deleted.txt"), before.deleted);
      // A target that still exists for the deleted path, apart from the copy-back target.
      await writeFile(join(base, "remaining.txt"), "remaining\n");

      const render = (block, values) =>
        block
          .replaceAll("<throwaway repository>", "repo")
          .replaceAll("<import commit>", importCommit)
          .replaceAll("<reviewed.head>", values.reviewed ?? reviewed)
          .replaceAll("<path>", values.file)
          .replaceAll("<target>", values.target)
          .replaceAll("<original hash>", values.original);

      const cases = [
        {
          label: "modified",
          file: "modified.txt",
          target: "modified.txt",
          original,
          content: after.modified,
          mode: 0o640,
        },
        {
          label: "added plain",
          file: "sub/added-plain.txt",
          target: "sub/added-plain.txt",
          original: "",
          content: after.addedPlain,
          mode: 0o644,
        },
      ];
      if (!isWindows) {
        cases.push(
          {
            label: "modified executable",
            file: "modified-exec.txt",
            target: "modified-exec.txt",
            original: originalExec,
            content: after.modifiedExec,
            mode: 0o755,
          },
          {
            label: "added executable",
            file: "sub/added-exec.txt",
            target: "sub/added-exec.txt",
            original: "",
            content: after.addedExec,
            mode: 0o755,
          },
        );
      }
      const deleted = {
        label: "deleted",
        file: "deleted.txt",
        target: "deleted.txt",
        original: originalDeleted,
      };
      const rejected = [
        { ...deleted, label: "remaining deleted target", target: "remaining.txt" },
        { ...deleted, label: "unreadable revision", reviewed: "0".repeat(40) },
        { ...deleted, label: "mistyped path", file: "missing.txt", original: "" },
        {
          label: "wrong executable bit",
          file: "modified-exec.txt",
          target: "modified.txt",
          original: originalExec,
        },
      ];

      const steps = [
        ...[...cases, deleted].flatMap((item) => [
          { name: `copy-back ${item.label}`, block: copyBack, item, status: 0 },
          { name: `delivery check ${item.label}`, block: delivery, item, status: 0 },
        ]),
        ...rejected.map((item) => ({
          name: `delivery check ${item.label}`,
          block: delivery,
          item,
          status: 1,
        })),
      ];
      // One shell runs every block. A subshell holds the `exit` of a block, and the marker line
      // after it names the block and its exit code.
      const script = steps
        .map(
          ({ name, block, item }) =>
            `(\n${render(block, item)}\n)\nprintf '\\n::block %s: %s\\n' '${name}' "$?"\n`,
        )
        .join("");

      await writeFile(join(base, "run.sh"), `umask 022\n${script}`);
      const run = await execa("bash", ["run.sh"], { cwd: base, reject: false, all: true });
      expect(
        run.stdout.split("\n").filter((line) => line.startsWith("::block ")),
        run.all,
      ).toEqual(steps.map(({ name, status }) => `::block ${name}: ${status}`));
      expect(run.exitCode, run.all).toBe(0);

      for (const item of cases) {
        expect(await readFile(join(base, item.target)), `${item.label} content`).toEqual(
          Buffer.from(item.content),
        );
        if (!isWindows) {
          expect((await stat(join(base, item.target))).mode & 0o777, item.label).toBe(item.mode);
        }
      }
      expect(await exists(join(base, deleted.target)), "deleted target").toBe(false);
    } finally {
      await removePath(base);
    }
  },
);
