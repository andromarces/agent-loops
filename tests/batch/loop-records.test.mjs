import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  applyWorkerModelRefusal,
  applyWorkerRateLimit,
  loopEntry,
  progress,
  workerRateLimitsFrom,
} from "../../src/batch/loop-records.mjs";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Requirement: a main manifest without rate-limited models reads as no rate-limited models.
// Usefulness: verifies the new manifest field stays optional for records written by main.
test("a manifest without rate-limited models reads as empty", () => {
  expect(workerRateLimitsFrom(undefined, "opencode")).toEqual([]);
  expect(applyWorkerRateLimit({}, "p/m1", "2099-01-01T00:00:00.000Z", "opencode")).toEqual({
    rateLimitedWorkerModels: [{ model: "p/m1", resetAt: "2099-01-01T00:00:00.000Z" }],
  });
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

// Usefulness: verifies an already recorded refusal returns the same manifest value, so the
// store skips the write on an all-unchanged update.
test("an unchanged refused worker model returns the same manifest value", () => {
  const value = { refusedWorkerModels: ["p/m1"] };
  expect(applyWorkerModelRefusal(value, "p/m1", "opencode")).toBe(value);
  expect(applyWorkerModelRefusal(value, "p/m2", "opencode")).toEqual({
    refusedWorkerModels: ["p/m1", "p/m2"],
  });
});

// Usefulness: verifies the CLI default model is recorded as a null refused entry and matches only
// the null entry, so another configured model is not treated as refused.
test("the CLI default worker model is stored as its own refused entry", () => {
  const empty = {};
  expect(applyWorkerModelRefusal(empty, null, "opencode")).toEqual({
    refusedWorkerModels: [null],
  });
  const withNull = { refusedWorkerModels: [null] };
  expect(applyWorkerModelRefusal(withNull, null, "opencode")).toBe(withNull);
  expect(applyWorkerModelRefusal(withNull, "p/m1", "opencode")).toEqual({
    refusedWorkerModels: [null, "p/m1"],
  });
});

// Usefulness: verifies later reset times win and an unchanged entry returns the manifest value.
// Not redundant: the store skips writes only when the same value returns for a repeated entry.
test("a rate-limit entry keeps the later reset and returns the same manifest when unchanged", () => {
  const empty = {};
  const first = applyWorkerRateLimit(empty, "p/m1", "2099-01-01T00:00:00.000Z", "opencode");
  expect(first).toEqual({
    rateLimitedWorkerModels: [{ model: "p/m1", resetAt: "2099-01-01T00:00:00.000Z" }],
  });
  expect(applyWorkerRateLimit(first, "p/m1", "2099-01-01T00:00:00.000Z", "opencode")).toBe(first);
  expect(applyWorkerRateLimit(first, "p/m1", "2098-01-01T00:00:00.000Z", "opencode")).toBe(first);
  expect(applyWorkerRateLimit(first, "p/m1", "2099-06-01T00:00:00.000Z", "opencode")).toEqual({
    rateLimitedWorkerModels: [{ model: "p/m1", resetAt: "2099-06-01T00:00:00.000Z" }],
  });
});

// Usefulness: verifies malformed rate-limit manifest entries are ignored and reported to the caller.
// Not redundant: no other test checks the malformed entry guard.
test("a malformed rate-limit entry is ignored with a warning", () => {
  const warnings = [];
  const entries = workerRateLimitsFrom(
    [
      { model: "p/m1", resetAt: "2099-01-01T00:00:00.000Z" },
      { model: "p/m2", resetAt: "bad" },
      null,
    ],
    "opencode",
    (message) => warnings.push(message),
  );
  expect(entries).toEqual([{ model: "p/m1", resetAt: "2099-01-01T00:00:00.000Z" }]);
  expect(warnings).toHaveLength(2);
});
