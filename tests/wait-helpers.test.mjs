import { expect, test } from "vite-plus/test";
import { pollUntil } from "./wait-helpers.mjs";

// Usefulness: a probe that never settles must not hold the wait past its deadline (#647 review).
// No other test covers the polling helper.
test("pollUntil rejects at its deadline when a probe never settles", async () => {
  const started = performance.now();
  await expect(pollUntil(() => new Promise(() => {}), 100)).rejects.toThrow(
    /not met within 100 ms/,
  );
  expect(performance.now() - started).toBeLessThan(2000);
  await expect(pollUntil(async () => 7, 100)).resolves.toBe(7);
});

// Usefulness: a probe result that arrives after the deadline must be rejected, even when the timer
// callback has not run yet (#647 review). The probe blocks the event loop past the deadline, so the
// timer cannot fire first.
test("pollUntil rejects a probe result that arrives after the deadline", async () => {
  const late = () => {
    const until = performance.now() + 150;
    while (performance.now() < until) {
      // Busy wait: the result is ready only after the 100 ms deadline.
    }
    return 7;
  };
  await expect(pollUntil(late, 100)).rejects.toThrow(/not met within 100 ms/);
});

// Usefulness: a forced timeout of the startup poll names it, so a failure record tells the polls apart.
test("pollUntil names the shim startup poll when it times out", async () => {
  await expect(pollUntil(() => undefined, 50, "shim startup")).rejects.toThrow(
    /^The shim startup poll did not finish within 50 ms\.$/,
  );
});

// Usefulness: a forced timeout of the liveness poll names it, so a failure record tells the polls apart.
test("pollUntil names the shim liveness poll when it times out", async () => {
  await expect(pollUntil(() => undefined, 50, "shim liveness")).rejects.toThrow(
    /^The shim liveness poll did not finish within 50 ms\.$/,
  );
});

// Usefulness: an unlabeled poll keeps its exact old message, so every existing caller sees no change.
test("pollUntil keeps the exact old message when no poll name is given", async () => {
  await expect(pollUntil(() => undefined, 50)).rejects.toThrow(
    /^The condition was not met within 50 ms\.$/,
  );
});
