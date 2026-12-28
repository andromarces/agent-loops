import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { runCodex } from "../../src/agents/codex.mjs";
import { exec } from "../../src/lib/exec.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

const SETTING = "model_auto_compact_token_limit=150000";
let home;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "codex-context-limit-"));
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValue({
    stdout: [
      JSON.stringify({ type: "thread.started", thread_id: "t-1" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
    ].join("\n"),
    stderr: "",
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The arguments of one turn. */
async function argsOf(sessionId, options) {
  vi.mocked(exec).mockClear();
  await runCodex({ kind: "codex", sessionId }, "p", { env: { CODEX_HOME: home }, ...options });
  return vi.mocked(exec).mock.calls[0][1];
}

// Usefulness: verifies `exec` and `exec resume` both receive the compaction limit as a config
// override, before the prompt marker, and a turn with no limit receives none.
test("codex passes the compaction limit on first and resumed turns", async () => {
  for (const sessionId of [null, "t-1"]) {
    for (const readOnly of [false, true]) {
      const args = await argsOf(sessionId, {
        readOnly,
        contextLimit: { tokens: 150_000, named: false },
      });

      expect(args[args.indexOf(SETTING) - 1]).toBe("-c");
      expect(args.includes("resume")).toBe(sessionId !== null);
      expect(await argsOf(sessionId, { readOnly })).not.toContain(SETTING);
    }
  }
});
