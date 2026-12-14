// Agent-loop OpenCode parent-guard plugin, installed at user scope by
// `agent-loop install`. The factory and its rationale live in
// `src/hook/opencode-plugin.mjs`. This template wires that factory to the
// shipped decision logic through a root alias without backslashes.
import { closeSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = "{{AGENT_LOOP_ROOT}}";

function aliasPath(root) {
  if (process.platform === "darwin") {
    const info = statSync(root, { bigint: true });
    return { path: `/.vol/${info.dev}/${info.ino}`, close: () => {} };
  }
  const fd = openSync(root, "r");
  return { path: `/proc/self/fd/${fd}`, close: () => closeSync(fd) };
}

const alias = aliasPath(packageRoot);
let createParentGuardPlugin;
let decideParentGuard;
try {
  ({ createParentGuardPlugin } = await import(
    pathToFileURL(join(alias.path, "src/hook/opencode-plugin.mjs")).href
  ));
  ({ decideParentGuard } = await import(
    pathToFileURL(join(alias.path, "src/hook/decision.mjs")).href
  ));
} finally {
  alias.close();
}

export default createParentGuardPlugin({
  decideParentGuard,
  instructionsPath: "{{AGENT_LOOP_INSTRUCTIONS}}",
});
