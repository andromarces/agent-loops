import { defineConfig } from "vite-plus";
import { ShardSequencer } from "./tests/shard-sequencer.mjs";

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
  // Format check only: the pre-commit hook never lints and never writes a file, because it keeps no
  // backup (ADR 0369). Oxfmt selects the file types it supports. The flag passes a commit with no
  // supported file.
  staged: {
    "*": "vp fmt --check --no-error-on-unmatched-pattern",
  },
});
