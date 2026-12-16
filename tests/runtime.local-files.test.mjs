import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { exists, removePath } from "./fs-helpers.mjs";
import { createLinkedWithEnv } from "./git-helpers.mjs";

const SECRET = "TOKEN-VALUE-MUST-NOT-APPEAR";
const created = [];

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await removePath(dir);
  }
});

const FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

async function runIn(linked, extra = {}) {
  let presentAtFirstTurn = null;
  const events = [];
  const orchestrator = {
    async run() {
      presentAtFirstTurn = await exists(join(linked, ".env"));
      return FINISH;
    },
  };
  const result = await runLoop({
    task: "t",
    cwd: linked,
    maxSteps: 3,
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: { orch: orchestrator, work: scripted([]), rev: scripted([]) },
    onEvent: (event) => events.push(event),
    ...extra,
  });
  return { result, presentAtFirstTurn, events };
}

const linkedWithEnv = () => createLinkedWithEnv(SECRET, created);

// Usefulness: verifies acceptance 1 on the headless path — the file is in
// --cwd before the first orchestrator turn, which is the first child spawn and
// the first snapshot, and a local-files event names it without content.
// Not redundant: it calls `runLoop` and reads the file inside the first orchestrator turn. The role tests cover the interactive path.
test("headless run copies local files before the first turn and reports names", async () => {
  const { linked } = await linkedWithEnv();

  const { result, presentAtFirstTurn, events } = await runIn(linked);

  expect(result.exitCode).toBe(0);
  expect(presentAtFirstTurn).toBe(true);
  const event = events.find((e) => e.type === "local-files");
  expect(event).toMatchObject({ copied: [".env"], existing: [], skipped: [] });
  expect(JSON.stringify(events)).not.toContain(SECRET);
});

// Usefulness: verifies the headless `local-files` event names an existing target too, and
// leaves its bytes alone.
// Not redundant: the other headless copy case has no pre-existing target.
test("headless event carries an existing local file", async () => {
  const { linked } = await linkedWithEnv();
  await writeFile(join(linked, ".env"), "pre-existing\n");

  const { result, events } = await runIn(linked);

  expect(result.exitCode).toBe(0);
  const event = events.find((e) => e.type === "local-files");
  expect(event).toMatchObject({ copied: [], existing: [".env"], skipped: [] });
  expect(await readFile(join(linked, ".env"), "utf8")).toBe("pre-existing\n");
});

// Usefulness: verifies acceptance 4 on the headless path — the opt-out copies
// nothing and emits no event.
// Not redundant: it calls `runLoop` with the option set to false and parses no flag. The CLI test passes the flag through `main`.
test("headless copyLocalFiles false copies nothing", async () => {
  const { linked } = await linkedWithEnv();

  const { presentAtFirstTurn, events } = await runIn(linked, { copyLocalFiles: false });

  expect(presentAtFirstTurn).toBe(false);
  expect(events.some((e) => e.type === "local-files")).toBe(false);
});
