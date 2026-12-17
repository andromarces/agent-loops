#!/usr/bin/env node
// Applies the probe timing of src/lib/exec-tree.mjs to an extracted pre-fix exec-tree.mjs.
// The edit is checked: it exits 1 when the anchor text is absent, so a changed source fails loudly
// instead of running an untimed arm.
import { readFileSync, writeFileSync } from "node:fs";

const [file] = process.argv.slice(2);
if (!file) {
  console.error("usage: node scripts/patch-probe-timing.mjs <exec-tree.mjs>");
  process.exit(1);
}
let text = readFileSync(file, "utf8");

const importAnchor = 'import { spawnSync } from "node:child_process";\n';
const importReplacement =
  importAnchor + 'import { closeSync, openSync, writeSync } from "node:fs";\n';
if (!text.includes(importAnchor)) {
  console.error("probe timing: import anchor not found in " + file);
  process.exit(1);
}
text = text.replace(importAnchor, importReplacement);

const handlerAnchor = [
  "function onParentSigTerm() {",
  "  try {",
  "    endCommandTrees();",
  "  } catch (error) {",
  "    logWarn(`process tree end failed on SIGTERM: ${error?.code ?? error?.message}`);",
  "  }",
  '  process.removeListener("SIGTERM", onParentSigTerm);',
  '  process.kill(process.pid, "SIGTERM");',
  "}",
].join("\n");

const handlerReplacement = [
  "function onParentSigTerm() {",
  "  const timingFile = process.env.AGENT_LOOP_PROBE_TREE_TIMING_FILE;",
  "  let timingFd;",
  "  if (timingFile) {",
  "    try {",
  '      timingFd = openSync(timingFile, "w");',
  "    } catch {",
  "      timingFd = undefined;",
  "    }",
  "  }",
  "  try {",
  "    endCommandTrees();",
  "  } catch (error) {",
  "    logWarn(`process tree end failed on SIGTERM: ${error?.code ?? error?.message}`);",
  "  }",
  "  const treeEndedAt = performance.now();",
  '  process.removeListener("SIGTERM", onParentSigTerm);',
  "  const blockMs = Number(process.env.AGENT_LOOP_PROBE_FORCE_BLOCK_MS ?? 0);",
  "  if (blockMs > 0) {",
  "    const until = performance.now() + blockMs;",
  "    while (performance.now() < until) {",
  "      // Probe-only synchronous block between the tree end and the re-send.",
  "    }",
  "  }",
  '  process.kill(process.pid, "SIGTERM");',
  "  const resentAt = performance.now();",
  "  if (timingFd !== undefined) {",
  "    writeSync(",
  "      timingFd,",
  "      `${JSON.stringify({ treeEndedAt, resentAt, treeEndToResendMs: resentAt - treeEndedAt })}\n`,",
  "    );",
  "    closeSync(timingFd);",
  "  }",
  "}",
].join("\n");

if (!text.includes(handlerAnchor)) {
  console.error("probe timing: handler anchor not found in " + file);
  process.exit(1);
}
text = text.replace(handlerAnchor, handlerReplacement);
writeFileSync(file, text);
console.log("probe timing applied to " + file);
