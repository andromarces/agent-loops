// Requirement (#1124): the caller cancel ends the preflight reads of `unreadableGateReason` before
// their own deadline, and the caller sees a cancel, not the warning-and-null of a failed read.
import { expect, it, vi } from "vite-plus/test";
import { unreadableGateReason } from "../../../src/lib/checks/ci-gate.mjs";
import {
  fakeGh,
  hungGh,
  PR_VIEW,
  prInfo,
  REPO_VIEW,
  routes,
  RULES_PAGE,
} from "./ci-gate-helpers.mjs";

const FREE_PLAN_403 =
  "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)";

// Usefulness: verifies acceptance of #1124 — an aborted caller signal ends a hung read long before
// the 60 s deadline, and the rejection is a cancel that the CLI maps to exit 130, not a null reason.
it("a canceled caller signal ends a hung preflight read as a cancel before the deadline", async () => {
  const controller = new AbortController();
  const started = vi.fn(() => controller.abort());
  const begun = Date.now();
  await expect(
    unreadableGateReason({
      pr: 42,
      cwd: ".",
      gh: hungGh(started, "gh was canceled"),
      timeoutMs: 60_000,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ isCanceled: true });
  expect(Date.now() - begun).toBeLessThan(5_000);
});

// Usefulness: verifies a run with no cancel keeps its bound — a hung read still ends at the
// deadline with a null reason, so the cancel path does not replace the timeout path.
it("a hung preflight read with no cancel still ends at the deadline with a null reason", async () => {
  const reason = await unreadableGateReason({
    pr: 42,
    cwd: ".",
    gh: hungGh(() => {}, "gh was canceled"),
    timeoutMs: 50,
    signal: new AbortController().signal,
  });
  expect(reason).toBeNull();
});

/** A `gh` double over `table` that records every call, so a test sees which reads ran. */
function recordingGh(table) {
  const calls = [];
  const gh = fakeGh(table);
  return { calls, gh: (args, ...rest) => (calls.push(args.join(" ")), gh(args, ...rest)) };
}

// Usefulness: verifies #1182 — the preflight starts no `gh pr checks`, which its answer never
// depends on, when the ruleset read settles something.
it("a readable ruleset read finishes the preflight with no pr checks", async () => {
  const { calls, gh } = recordingGh(routes());
  expect(await unreadableGateReason({ pr: 42, cwd: ".", gh })).toBeNull();
  expect(calls.some((call) => call.startsWith("pr checks"))).toBe(false);
});

const UNREADABLE_RULESETS = [
  [PR_VIEW, prInfo()],
  [REPO_VIEW, "andromarces/agent-loops"],
  [RULES_PAGE, `stderr: ${FREE_PLAN_403}`],
];
const PROTECTION = "api repos/andromarces/agent-loops/branches/main/protection";

// Usefulness: verifies #1182 keeps the one refusal the preflight exists for, an unreadable ruleset
// source, and that the one protection read it makes then starts no `gh pr checks`.
it("an unreadable ruleset source is still refused, with no pr checks", async () => {
  const { calls, gh } = recordingGh([...UNREADABLE_RULESETS, [PROTECTION, null]]);
  const refused = await unreadableGateReason({ pr: 42, cwd: ".", gh });
  expect(refused?.code).toBe("rulesets-unreadable");
  expect(refused?.message).toMatch(/repository rulesets/);
  expect(calls.some((call) => call.startsWith("pr checks"))).toBe(false);
});

// Usefulness: verifies #1182 changes no result — an unreadable ruleset source beside a protection read
// that fails (HTTP 502) is no refusal, as before: the failed read leaves the gate to read at finish.
it("an unreadable ruleset source beside a failed protection read is no refusal", async () => {
  const gh = fakeGh([...UNREADABLE_RULESETS, [PROTECTION, "stderr: gh: Bad Gateway (HTTP 502)"]]);
  expect(await unreadableGateReason({ pr: 42, cwd: ".", gh })).toBeNull();
});

const RULESETS = "api repos/andromarces/agent-loops/rules";

/** A `gh` over `table` whose replies to `routes` wait until every one of those reads has started, or until the call is canceled. */
function bothStartedGh(table, routes) {
  const gh = fakeGh(table);
  let started = 0;
  let allStarted;
  const barrier = new Promise((resolve) => (allStarted = resolve));
  return async (args, cwd, { signal } = {}) => {
    if (routes.some((route) => args.join(" ").startsWith(route))) {
      if (++started === routes.length) allStarted();
      const canceled = new Promise((resolve) =>
        signal?.addEventListener("abort", () => resolve("canceled"), { once: true }),
      );
      if ((await Promise.race([barrier, canceled])) === "canceled") {
        return { status: 1, stdout: "", stderr: "gh was canceled" };
      }
    }
    return gh(args, cwd, { signal });
  };
}

// Usefulness: verifies #1182 changes no result within the same deadline — the ruleset and protection
// reads run together. Each reply settles only once both reads have started, so reads that run one after
// the other never settle, with no reliance on a wall-clock margin.
it("an unreadable ruleset source beside a slow protection read is refused within the deadline", async () => {
  const gh = bothStartedGh([...UNREADABLE_RULESETS, [PROTECTION, null]], [RULESETS, PROTECTION]);
  const refused = await unreadableGateReason({ pr: 42, cwd: ".", gh, timeoutMs: 5_000 });
  expect(refused?.message).toMatch(/repository rulesets/);
});

// Usefulness: verifies #1182 — a ruleset read that settles something ends the preflight at once, so a
// protection read that does not answer is canceled and never holds the declaration open.
it("a settled ruleset read cancels a protection read that does not answer", async () => {
  const hung = hungGh(() => {}, "gh was canceled");
  const gh = (args, cwd, options) =>
    args.join(" ") === PROTECTION ? hung(args, cwd, options) : fakeGh(routes())(args, cwd, options);
  const begun = Date.now();
  expect(await unreadableGateReason({ pr: 42, cwd: ".", gh, timeoutMs: 60_000 })).toBeNull();
  expect(Date.now() - begun).toBeLessThan(5_000);
});

// Usefulness: verifies the whole pre-declare confirm read ends at its bound plus one child-exit
// grace when a retry is still running at the deadline, so a retry gets no extra grace (issue #2267).
it("the confirm read ends at the bound plus one child-exit grace when a retry is still running", async () => {
  let views = 0;
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      views += 1;
      if (views === 1) {
        return {
          status: 1,
          stdout: "",
          stderr: "HTTP 503: 503 Service Unavailable (https://api.github.com/graphql)",
        };
      }
      return new Promise((resolve) => {
        setTimeout(
          () =>
            resolve({
              status: 1,
              stdout: "",
              stderr: "HTTP 503: 503 Service Unavailable (https://api.github.com/graphql)",
            }),
          1500,
        );
      });
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: "andromarces/agent-loops", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unmatched" };
  };

  const started = Date.now();
  const reason = await unreadableGateReason({
    pr: 42,
    cwd: ".",
    gh,
    timeoutMs: 800,
    retryTransient: true,
    childExitGraceMs: 300,
  });
  const elapsed = Date.now() - started;

  expect(reason).toBeNull();
  expect(views).toBe(2);
  expect(elapsed).toBeGreaterThanOrEqual(1_000);
  expect(elapsed).toBeLessThan(1_400);
});

// Usefulness: verifies no second read starts when the clock is past the deadline even though the
// deadline timer has not fired, so the retry decision uses the clock rather than the timer
// (issue #2267).
it("starts no retry when the clock is past the deadline even though the timer has not fired", async () => {
  let views = 0;
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      views += 1;
      return {
        status: 1,
        stdout: "",
        stderr: "HTTP 503: 503 Service Unavailable (https://api.github.com/graphql)",
      };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: "andromarces/agent-loops", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unmatched" };
  };
  let entered = false;
  const now = () => (entered ? 900 : ((entered = true), 0));

  const reason = await unreadableGateReason({
    pr: 42,
    cwd: ".",
    gh,
    timeoutMs: 800,
    retryTransient: true,
    now,
  });

  expect(reason).toBeNull();
  expect(views).toBe(1);
});

// Usefulness: verifies no retry starts when the clock reaches the deadline exactly, so the retry
// bound is the boundary of ADR 0233 and ADR 0235. Not redundant: the test above passes the
// deadline, this one meets it.
it("starts no retry when the clock reaches the deadline exactly", async () => {
  let views = 0;
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      views += 1;
      return {
        status: 1,
        stdout: "",
        stderr: "HTTP 503: 503 Service Unavailable (https://api.github.com/graphql)",
      };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: "andromarces/agent-loops", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unmatched" };
  };
  let calls = 0;
  const now = () => (calls++ === 0 ? 0 : 800);

  const reason = await unreadableGateReason({
    pr: 42,
    cwd: ".",
    gh,
    timeoutMs: 800,
    retryTransient: true,
    now,
  });

  expect(reason).toBeNull();
  expect(views).toBe(1);
});

// Usefulness: verifies a non-retryable failure is not retried and keeps the warn-and-null
// outcome, so the retry covers only the ADR 0233 failure classes. Not redundant: the existing
// retry tests cover the retryable classes only.
it("a non-retryable failure makes one read and keeps the warn-and-null outcome", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const base = fakeGh(routes());
    let repoViews = 0;
    const gh = async (args, cwd, options) => {
      if (args[0] === "repo" && args[1] === "view") {
        repoViews += 1;
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      return base(args, cwd, options);
    };

    expect(await unreadableGateReason({ pr: 42, cwd: ".", gh, retryTransient: true })).toBeNull();
    expect(repoViews).toBe(1);
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: verifies the classic-protection server-error text is retried on one line and across
// several lines, so a 502 from that read does not end the retry early (ADR 0233, #2272). Not
// redundant: no test in this file covers the text form.
it("retries the classic-protection server-error text on one line and across several lines", async () => {
  const forms = [
    "gh: Bad Gateway (HTTP 502)",
    "gh: Bad Gateway\nupstream detail one\nupstream detail two (HTTP 502)",
  ];
  for (const form of forms) {
    const base = fakeGh([
      [PR_VIEW, prInfo()],
      [REPO_VIEW, "andromarces/agent-loops"],
      [RULES_PAGE, `stderr: ${FREE_PLAN_403}`],
      [PROTECTION, `stderr: ${FREE_PLAN_403}`],
    ]);
    let protectionReads = 0;
    const gh = async (args, cwd, options) => {
      if (args.join(" ") === PROTECTION) {
        protectionReads += 1;
        if (protectionReads === 1) {
          return { status: 1, stdout: "", stderr: form };
        }
      }
      return base(args, cwd, options);
    };

    const refused = await unreadableGateReason({ pr: 42, cwd: ".", gh, retryTransient: true });
    expect(refused?.code).toBe("rulesets-unreadable");
    expect(protectionReads).toBe(2);
  }
});

// Usefulness: verifies a cancel during the retry pause or during a retry keeps the cancel and the
// log lines of a cancel during the first read, so the runtime resolver reports the same
// `the PR read failed` result (issue #2267).
it("a cancel during the retry pause or a retry matches a cancel during the first read", async () => {
  const run = async (mode, abortAt) => {
    const controller = new AbortController();
    const errors = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
    let views = 0;
    const canceledReply = () => ({ status: 1, stdout: "", stderr: "gh: canceled" });
    const gh = async (args, cwd, options = {}) => {
      if (args[0] === "pr" && args[1] === "view") {
        views += 1;
        if (mode !== "first" && views === 1) {
          return {
            status: 1,
            stdout: "",
            stderr: "HTTP 503: 503 Service Unavailable (https://api.github.com/graphql)",
          };
        }
        return new Promise((resolve) => {
          const end = () => resolve(canceledReply());
          if (options.signal?.aborted) end();
          else options.signal?.addEventListener("abort", end, { once: true });
        });
      }
      if (args[0] === "repo" && args[1] === "view") {
        return { status: 0, stdout: "andromarces/agent-loops", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unmatched" };
    };

    const timer = setTimeout(() => controller.abort(), abortAt);
    let rejection;
    try {
      await unreadableGateReason({
        pr: 42,
        cwd: ".",
        gh,
        timeoutMs: 60_000,
        retryTransient: true,
        signal: controller.signal,
      });
    } catch (err) {
      rejection = err;
    } finally {
      clearTimeout(timer);
      spy.mockRestore();
    }
    return { rejection, errors, views };
  };

  const first = await run("first", 10);
  const pause = await run("pause", 100);
  const retry = await run("retry", 700);

  expect(first.rejection).toMatchObject({ isCanceled: true });
  expect(first.errors).toEqual([]);
  expect(pause.rejection).toMatchObject({ isCanceled: true });
  expect(pause.errors).toEqual(first.errors);
  expect(retry.rejection).toMatchObject({ isCanceled: true });
  expect(retry.errors).toEqual(first.errors);
  expect(first.views).toBe(1);
  expect(pause.views).toBe(1);
  expect(retry.views).toBe(2);
});
