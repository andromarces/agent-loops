import { afterEach, expect, test, vi } from "vite-plus/test";
import { applyWorkerModelRefusal, loopEntry, progress } from "../../src/batch/loop-records.mjs";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Usefulness: verifies issue #1934 — a progress line can carry external error text, so a
// secret-named environment value in it must print in its redacted form and never raw.
// Not redundant: no other test covers the redaction of the progress() stderr line.
test("a progress line redacts a secret-named environment value", () => {
  const value = "synthetic-progress-token-4c1d";
  vi.stubEnv("AGENT_LOOP_SYNTH_TOKEN", value);
  const written = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  try {
    progress(`work tree kept: https://user:${value}@example.test/repo`);
  } finally {
    spy.mockRestore();
  }
  const stderr = written.join("");

  expect(stderr).not.toContain(value);
  expect(stderr).toBe(
    "[agent-loop] batch: work tree kept: https://user:[redacted:AGENT_LOOP_SYNTH_TOKEN]@example.test/repo\n",
  );
});

// Usefulness: verifies the partial classification reads only `notDone`, so a non-empty `deferred`
// cannot mark a delivered loop partial while a real `notDone` item still does (issue #2083).
// Not redundant: no existing test pairs a non-empty `deferred` with `notDone: "none"`.
test("a deferred item alone does not mark a delivered loop not-done", () => {
  const loop = {
    issue: 11,
    status: "succeeded",
    pr: 11,
    pullRequestClosesIssue: true,
    report: {
      summary: { notDone: "none", deferred: "a live clasp push and a maintainer action" },
    },
  };

  expect(loopEntry(loop).partial).toBeUndefined();

  const gap = loopEntry({
    ...loop,
    report: {
      summary: { notDone: "the migration is not applied", deferred: "a live clasp push" },
    },
  });
  expect(gap.partial).toBe(true);
  expect(gap.partialReasons).toContain("not-done");
});

// Usefulness: verifies an already recorded refusal and active fallback return the same manifest
// value, so the store skips the write on an all-unchanged update.
test("an unchanged refused worker model returns the same manifest value", () => {
  const value = {
    refusedWorkerModels: ["p/m1"],
    fallbackWorkerActive: true,
  };
  expect(applyWorkerModelRefusal(value, "p/m1", "p/m2")).toBe(value);
  expect(applyWorkerModelRefusal(value, "p/m2", "p/m2")).toEqual({
    refusedWorkerModels: ["p/m1", "p/m2"],
    fallbackWorkerActive: true,
  });
});
