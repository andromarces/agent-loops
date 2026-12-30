import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { spawnHeadless } from "../../src/batch/worker.mjs";
import { readLoop, readManifest } from "../../src/batch/store.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { writeFakeOpenCode } from "../agents/opencode-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { batchRepo, fakeGh, noNotify, preparedFor, valueAfter } from "./supervisor-helpers.mjs";

let scratch = null;

afterEach(async () => {
  if (scratch !== null) await removePath(scratch);
  scratch = null;
});

// Usefulness: verifies a real fake opencode child through a headless abort and batch fallback launch.
// Not redundant: this checks the child result event, supervisor fallback, and fallback launch together.
test("a headless rate-limit abort continues the batch loop on the fallback model", async () => {
  scratch = await mkdtemp(join(tmpdir(), "batch-rate-limit-e2e-"));
  const stateFile = join(scratch, "opencode-state.txt");
  const fakeScript = [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const modelIndex = args.indexOf('--model');",
    "const model = modelIndex >= 0 ? args[modelIndex + 1] : 'o/m';",
    // The read of the stored rules before a resume: a session with no rule.
    "if (args[0] === 'api') {",
    "  process.stdout.write(JSON.stringify({ data: { id: args.at(-1).slice('/api/session/'.length) } }));",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'session') {",
    "  const sid = args.at(-1);",
    "  const raw = sid.replace(/^sess-/, '');",
    "  const cut = raw.indexOf('/');",
    "  const providerID = raw.slice(0, cut);",
    "  const id = raw.slice(cut + 1);",
    "  process.stdout.write(JSON.stringify({ messages: [{ id: 'm1', type: 'assistant', model: { providerID, id } }] }));",
    "  process.exit(0);",
    "}",
    "const sessionIndex = args.indexOf('--session');",
    "const session = sessionIndex >= 0 ? args[sessionIndex + 1] : 'sess-' + model;",
    "const prompt = fs.readFileSync(0, 'utf8');",
    "const text = (value) => process.stdout.write(JSON.stringify({ type: 'text', sessionID: session, part: { text: value, messageID: 'm1' } }) + '\\n');",
    "const record = (value) => '```agent-loop-report\\n' + JSON.stringify(value) + '\\n```';",
    "if (model === 'p/m1') {",
    "  process.stdout.write(JSON.stringify({ type: 'retry', attempt: 2, error: { type: 'provider.rate-limit', status: 429, retryAfterMs: 55525000 } }) + '\\n');",
    "  setInterval(() => {}, 1000);",
    "} else if (model === 'p/m2') {",
    "  text(record({ conclusion: 'done', why: 'ok', blockers: 'none', checks: 'none' }));",
    "} else if (model === 'r/m') {",
    "  text(record({ conclusion: 'done', why: 'ok', blockers: 'none', checks: 'none', verdict: 'accept' }));",
    "} else {",
    "  const count = fs.existsSync(process.env.FAKE_OPENCODE_STATE) ? Number(fs.readFileSync(process.env.FAKE_OPENCODE_STATE, 'utf8')) : 0;",
    "  fs.writeFileSync(process.env.FAKE_OPENCODE_STATE, String(count + 1));",
    "  if (count >= 2) text(JSON.stringify({ action: 'abort', reason: 'second child stop' }));",
    "  else if (prompt.includes('Role execution result:') && prompt.includes('quotaExhausted')) text(JSON.stringify({ action: 'abort', reason: 'worker quota stop' }));",
    "  else text(JSON.stringify({ action: 'run_worker', prompt: 'do work' }));",
    "}",
  ];
  const bin = await writeFakeOpenCode(scratch, fakeScript);
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    orchestrator: "opencode",
    worker: "opencode",
    reviewer: "opencode",
    orchestratorModel: "o/m",
    workerModel: "p/m1",
    reviewerModel: "r/m",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const oldPath = process.env.PATH;
  const oldState = process.env.FAKE_OPENCODE_STATE;
  const spawned = [];
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
  process.env.FAKE_OPENCODE_STATE = stateFile;
  try {
    const result = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        installSignal: false,
        reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, requireCi: null }),
        spawn: async (options) => {
          spawned.push(options.args);
          return spawnHeadless(options);
        },
      },
    });
    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toContain("--worker-model");
    expect(valueAfter(spawned[0], "--worker-model")).toBe("p/m1");
    expect(valueAfter(spawned[1], "--worker-model")).toBe("p/m2");
    expect(valueAfter(spawned[1], "--continue-from")).toBe(valueAfter(spawned[0], "--transcript"));
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const transcript = JSON.parse(await readFile(loop.transcript, "utf8"));
    const resultEvent = transcript.events.find(
      (event) => event.type === "result" && event.role === "worker",
    );
    expect(resultEvent.result).toMatchObject({ status: "error", quotaExhausted: true });
    expect(typeof resultEvent.result.quotaResetAt).toBe("string");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.rateLimitedWorkerModels).toEqual([
      { model: "p/m1", resetAt: resultEvent.result.quotaResetAt },
    ]);
    expect(result.exitCode).toBe(1);
  } finally {
    process.env.PATH = oldPath;
    if (oldState === undefined) delete process.env.FAKE_OPENCODE_STATE;
    else process.env.FAKE_OPENCODE_STATE = oldState;
  }
});
