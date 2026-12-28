import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { writeState } from "../../src/lib/runstate.mjs";
import {
  cleanup,
  INIT_OVERRIDES,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  reviewerTurn,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

vi.mock("../../src/lib/runstate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, writeState: vi.fn(real.writeState) };
});

const test = createBarrierTest();

afterEach(cleanup);

const PRESENT = "Read again from disk each file that you assess.";
const ACCEPT = `\`\`\`agent-loop-report\n${JSON.stringify({ conclusion: "done", why: "ok", blockers: "none", checks: "none", verdict: "accept" })}\n\`\`\``;

async function dirtyRepo() {
  const repo = await newRunRepo();
  await writeFile(join(repo, "a.txt"), "1");
  await writeFile(join(repo, "b.txt"), "1");
  await execa("git", ["add", "-A"], { cwd: repo });
  await execa("git", ["commit", "-qm", "files"], { cwd: repo });
  return repo;
}

// Usefulness: acceptance #2722: the list survives a separate role dispatch process, an unchanged one adds no state write, and a failed turn drops it.
test("the baseline lives in the state file across separate reviewer dispatches", async () => {
  const repo = await dirtyRepo();
  const heldDuringTurn = [];
  const readDuringTurn = async (reply) => {
    heldDuringTurn.push((await readRepoState(repo)).roles.reviewer.reviewedBaseline);
    return reply;
  };
  const reviewer = recordingAdapter([]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const writes = async (reply = ACCEPT, init = []) => {
    reviewer.run = async function (state, prompt) {
      this.recorded.push({ prompt });
      state.sessionId ??= "sess-r";
      return readDuringTurn(reply);
    };
    vi.mocked(writeState).mockClear();
    await reviewerTurn(repo, agents, init);
    return vi.mocked(writeState).mock.calls.length;
  };

  await writes(ACCEPT, INIT_OVERRIDES);
  const recorded = (await readRepoState(repo)).roles.reviewer.reviewedBaseline;
  expect(recorded).toMatchObject({ sessionId: "sess-r", kind: "fake2", files: [] });
  await writeFile(join(repo, "a.txt"), "2");
  const changedWrites = await writes();
  expect(reviewer.recorded.at(-1).prompt).toContain('- "a.txt"');
  expect(reviewer.recorded.at(-1).prompt).not.toContain("b.txt");
  const changed = JSON.stringify((await readRepoState(repo)).roles.reviewer.reviewedBaseline);

  const unchangedWrites = await writes();

  expect(unchangedWrites).toBe(changedWrites);
  expect(JSON.stringify((await readRepoState(repo)).roles.reviewer.reviewedBaseline)).toBe(changed);
  // A dispatch that dies during a turn leaves no baseline for the resumed session.
  expect(heldDuringTurn).toEqual([undefined, undefined, undefined]);

  await writes(() => {});
  reviewer.run = async () => {
    throw new Error("turn failed");
  };
  await reviewerTurn(repo, agents);
  expect((await readRepoState(repo)).roles.reviewer.reviewedBaseline).toBeUndefined();
  await writes();
  expect(reviewer.recorded.at(-1).prompt).toContain(PRESENT);
});
