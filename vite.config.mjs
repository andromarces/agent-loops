import { defineConfig } from "vite-plus";
import { ShardSequencer } from "./tests/shard-sequencer.mjs";

export default defineConfig({
  test: {
    testTimeout: 15000,
    globalSetup: ["./tests/git-template-setup.mjs"],
    setupFiles: ["./tests/setup-tmpdir.mjs"],
    sequence: { sequencer: ShardSequencer },
  },
  // Oxfmt and Oxlint defaults. The empty blocks keep both tools on this file.
  fmt: {},
  lint: {},
  // Format only: the pre-commit hook never lints. Oxfmt selects the file types it
  // supports, and the flag keeps a commit with no supported file from failing.
  staged: {
    "*": "vp fmt --no-error-on-unmatched-pattern",
  },
});
