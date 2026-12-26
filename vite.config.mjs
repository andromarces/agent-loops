import { execFileSync } from "node:child_process";
import { defineConfig } from "vite-plus";
import { programOnPath } from "./src/lib/program-lookup.mjs";
import { ShardSequencer } from "./tests/shard-sequencer.mjs";

// The hook runs `vp staged --no-stash`, so no backup can undo a task (ADR 0369). Formatting beside
// a hidden unstaged edit can leave conflict markers, so a partly staged file makes the rule check.
function formatStaged(files) {
  const status = execFileSync(programOnPath("git"), ["status", "-z", "--untracked-files=no"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).split("\0");
  let partlyStaged = false;
  for (let i = 0; i < status.length - 1; i++) {
    const [index, workTree] = status[i];
    partlyStaged ||= index !== " " && workTree !== " ";
    // The next field of a rename or a copy is the old name, not an entry.
    if (/[RC]/.test(index + workTree)) i++;
  }
  // The runner appends no file to a function task, and its argument parser has no escape.
  const paths = files.map((file) => `"${file.replaceAll('"', `"'"'"`)}"`);
  const check = partlyStaged ? "--check " : "";
  return `vp fmt ${check}--no-error-on-unmatched-pattern ${paths.join(" ")}`;
}

export default defineConfig({
  test: {
    testTimeout: 15000,
    globalSetup: ["./tests/git-template-setup.mjs"],
    setupFiles: ["./tests/setup-tmpdir.mjs"],
    sequence: { sequencer: ShardSequencer },
  },
  // Oxfmt keeps its defaults. Oxlint fails on a warning. Both blocks keep the
  // tools on this file.
  fmt: {},
  lint: { options: { denyWarnings: true } },
  // Format only: the pre-commit hook never lints. Oxfmt selects the file types it
  // supports, and the flag keeps a commit with no supported file from failing.
  staged: {
    "*": formatStaged,
  },
});
