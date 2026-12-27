import { expect, test } from "vite-plus/test";
import {
  batchScreen,
  frame,
  listScreen,
  loopScreen,
  roleScreen,
  textWidth,
} from "../../src/status/view.mjs";

const lines = (screen, { cursor = 0, columns = 80, rows = 60 } = {}) =>
  frame(screen, { cursor, offset: 0, columns, rows }).lines;
const loop = (key, state, more = {}) => ({ key: String(key), state, ...more });
const batch = (id, state, loops = [], more = {}) => ({
  id,
  repo: "agent-loops",
  state,
  createdAt: "2026-12-26T10:00:00.000Z",
  loops,
  ...more,
});
const run = (id, state, more = {}) => ({ id, repo: "docs-site", state, ...more });
const done = (count) => Array.from({ length: count }, (_, i) => loop(i + 1, "succeeded"));

// Usefulness: the first list matches the order, words, and layout of the issue example.
test("the list orders by need, run, wait, end, then newest first", () => {
  const screen = listScreen(
    {
      batches: [
        batch("old-done", "completed", done(2), { createdAt: "2026-12-25T00:00:00.000Z" }),
        batch("waits", "waiting", [loop(1, "waiting")]),
        batch("runs", "running", [...done(1), loop(2, "running")]),
        batch("owner", "running", [loop(1, "needs-owner")]),
      ],
      roleRuns: [
        run("r-done", "finished", { lastDispatchAt: "2026-12-26T00:00:00.000Z" }),
        run("r-int", "interrupted", { title: "Fix the search index" }),
        run("r-new", "dispatched", { pr: 2652, lastDispatchAt: "2026-12-27T00:00:00.000Z" }),
      ],
    },
    120,
  );
  expect(lines(screen, { columns: 120 })).toEqual([
    "2 need you · 2 running · 1 waiting · 2 done",
    "",
    "> ! batch  owner  agent-loops  needs you  0/1 done",
    "  ! role   docs-site    interrupted  Fix the search index",
    "  > role   docs-site    dispatched   PR #2652",
    "  > batch  runs  agent-loops  running    1/2 done",
    "  ~ batch  waits  agent-loops  waiting    0/1 done",
    "  + role   docs-site    finished",
    "  + batch  old-done  agent-loops  completed  2/2 done",
    "",
    "Up/Down move · Enter open · r refresh · q quit",
  ]);
});

// Usefulness: every stored state has a word and symbol, and an unknown one prints raw.
test("every status shows its symbol and word", () => {
  const batches = [
    "running",
    "waiting",
    "paused",
    "interrupted",
    "completed",
    "failed",
    "stale",
    "unreadable",
    "constructor",
  ].map((state) => batch(`b-${state}`, state));
  const roleRuns = ["active", "dispatched", "halted", "finished", "aborted"].map((state) =>
    run(`r-${state}`, state),
  );
  const text = lines(listScreen({ batches, roleRuns }, 80)).join("\n");
  for (const mark of [
    "> batch  b-running",
    "~ batch  b-waiting",
    "~ batch  b-paused",
    "! batch  b-interrupted",
    "+ batch  b-completed",
    "x batch  b-failed",
    "! batch  b-stale",
    "! batch  b-unreadable",
    "? batch  b-constructor",
    "> role   docs-site    active",
    "> role   docs-site    dispatched",
    "x role   docs-site    halted",
    "+ role   docs-site    finished",
    "- role   docs-site    aborted",
  ]) {
    expect(text).toContain(mark);
  }
  expect(text).toContain("constructor  0/0 done");
});

// Usefulness: loops order by need, failed, partial, running, waiting, done, stopped, queued.
test("a batch screen orders its loops and counts the queued ones", () => {
  const screen = batchScreen(
    batch("b1", "running", [
      loop(1, "skipped"),
      loop(2, "queued"),
      loop(3, "succeeded", { pr: 2650 }),
      loop(4, "waiting", { reason: "waits for #9" }),
      loop(5, "running"),
      loop(6, "partial", { reason: "not-done" }),
      loop(7, "failed", { reason: "aborted" }),
      loop(8, "needs-owner", { pr: 2651, decision: { id: "d", state: "pending" } }),
      loop(9, "stopped"),
      loop(10, "queued"),
      loop(11, "strange"),
      loop(12, "stale"),
      loop(13, "unreadable"),
      loop(14, "interrupted"),
    ]),
    80,
  );
  expect(lines(screen)).toEqual([
    "RUNNING · 1/14 done · 2 need you",
    "",
    "> ! 8   needs you    PR #2651  pick an option",
    "  ! 12  stale",
    "  ! 13  unreadable",
    "  x 7   failed       aborted",
    "  ! 14  interrupted",
    "  * 6   partial      not-done",
    "  > 5   running",
    "  ~ 4   waiting      waits for #9",
    "  + 3   done         PR #2650",
    "  - 1   skipped",
    "  - 9   stopped",
    "  ? 11  strange",
    "  . 2 queued",
    "",
    "Up/Down move · Enter open · Esc back · r refresh · q quit",
  ]);
  // The queued count is not selectable.
  expect(screen.body.filter((item) => item.id !== undefined)).toHaveLength(12);
});

// Usefulness: a 10-item batch fits 80 by 15 with and without queued items and a resume line.
test.each([0, 4])("a 10-item batch with %i queued fits 80 columns and 15 lines", (queued) => {
  const loops = Array.from({ length: 10 }, (_, i) =>
    i < queued
      ? loop(2600 + i, "queued")
      : loop(2600 + i, "failed", { pr: 2650 + i, reason: "step-budget-exhausted" }),
  );
  const screen = batchScreen(
    batch("20261226-163613-5beb4dab", "paused", loops, {
      pauseReason: "the ownership lock of item 12 is held by a live process",
      overlapGroups: 2,
    }),
    80,
  );
  const out = lines(screen, { rows: 15 });
  expect(out.length).toBeLessThanOrEqual(15);
  expect(out.every((line) => textWidth(line) <= 80)).toBe(true);
  expect(out[0]).toContain("2 overlap groups");
  expect(out[1]).toMatch(
    /^agent-loop batch resume --batch 20261226-163613-5beb4dab {2}# the .*\.\.\.$/,
  );
  expect(out.at(-1)).toContain("q quit");
  expect(out.join("\n")).toContain(queued ? ". 4 queued" : "2600");
});

// Usefulness: wide characters count as two columns and are never split.
test("long wide text is cut to the width without splitting a surrogate pair", () => {
  expect(textWidth("a漢😀e\u0301")).toBe(6);
  const screen = listScreen(
    { batches: [], roleRuns: [run("r", "active", { title: "😀漢".repeat(60) })] },
    40,
  );
  const row = lines(screen, { columns: 40 })[2];
  expect(textWidth(row)).toBeLessThanOrEqual(40);
  expect(row.endsWith("...")).toBe(true);
  expect(row.isWellFormed()).toBe(true);
});

// Usefulness: the answer command stays one unbroken line, however narrow the terminal is.
test("a loop screen shows options, recommendation, and the unbroken answer command", () => {
  const command = "agent-loop batch answer --batch b1 --decision d1 --option resume";
  const target = loop(7, "needs-owner", {
    pr: 9,
    reason: "pr-head-unresolved",
    next: "compare pull request 9 head with the reviewed commit, then merge or resume",
    decision: {
      id: "d1",
      state: "pending",
      reason: "pr-head-unresolved",
      options: [
        { key: "resume", label: "Resume the loop" },
        { key: "abandon", label: "Stop the loop" },
      ],
      recommended: "resume",
      command,
      followUp: "agent-loop batch resume --batch b1",
    },
  });
  const out = lines(loopScreen(batch("b1", "waiting", [target]), target, 40), { columns: 40 });
  expect(out).toContain(command);
  expect(out).toContain("agent-loop batch resume --batch b1");
  const text = out.join("\n");
  expect(text).toContain("! 7 · needs you");
  expect(text).toContain("PR #9");
  expect(text).toContain("resume   Resume the loop");
  expect(text).toContain("Recommended: resume");
  expect(text).toContain("abandon  Stop the loop");
  expect(text).not.toContain("null");
  expect(text).not.toContain("undefined");
});

// Usefulness: an answered decision shows its state and offers no command.
test("an answered decision shows no command", () => {
  const target = loop(7, "needs-owner", {
    decision: { id: "d1", state: "answered", answer: "resume" },
  });
  const text = lines(loopScreen(batch("b1", "waiting", [target]), target, 80)).join("\n");
  expect(text).toContain("Decision answered: resume");
  expect(text).not.toContain("batch answer");
});

// Usefulness: a role detail shows only the fields that exist.
test("a role screen shows state, pull request, reason, and next step when present", () => {
  const full = lines(
    roleScreen(run("r", "halted", { pr: 3, reason: "boom", title: "Fix", next: "do this" }), 80),
  ).join("\n");
  expect(full).toContain("x role · docs-site · halted");
  for (const part of ["PR #3", "Task: Fix", "Reason: boom", "do this"]) {
    expect(full).toContain(part);
  }
  const bare = lines(roleScreen(run("r", "active"), 80));
  expect(bare.join("\n")).not.toMatch(/PR|Reason|Next|Task/);
});

// Usefulness: a list longer than the terminal scrolls so the cursor stays visible.
test("a long list scrolls to the cursor", () => {
  const roleRuns = Array.from({ length: 30 }, (_, i) =>
    run(`r${String(i).padStart(2, "0")}`, "active", { title: `task ${i}` }),
  );
  const screen = listScreen({ batches: [], roleRuns }, 80);
  const { lines: out, offset } = frame(screen, { cursor: 25, offset: 0, columns: 80, rows: 10 });
  expect(out).toHaveLength(10);
  expect(offset).toBeGreaterThan(0);
  expect(out.filter((line) => line.startsWith("> "))).toHaveLength(1);
  expect(out.join("\n")).toContain("> > role");
  expect(out.at(-1)).toContain("q quit");
});

// Usefulness: an empty list still says what it holds.
test("an empty store has a short message", () => {
  expect(lines(listScreen({ batches: [], roleRuns: [] }, 80))[0]).toBe(
    "No batch or role run in the runs root.",
  );
});

// Usefulness: a repository name is cut only when its line would not fit.
test("the repository column takes the width that the terminal leaves", () => {
  const repo = "a-repository-with-a-very-long-name";
  const snapshot = {
    batches: [batch("20261226-163613-5beb4dab", "running", done(2), { repo })],
    roleRuns: [run("r", "active", { repo, pr: 12 })],
  };
  const wide = lines(listScreen(snapshot, 120), { columns: 120 }).slice(2, 4);
  expect(wide.every((line) => line.includes(repo))).toBe(true);
  const narrow = lines(listScreen(snapshot, 80), { columns: 80 }).slice(2, 4);
  expect(narrow[0]).toMatch(/a-reposit.*\.\.\. {2}running {2}2\/2 done$/);
  expect(narrow[1]).toContain(`${repo}  active`);
  expect(narrow[1]).toContain("PR #12");
});

// Usefulness: a width below the ellipsis and supplementary kana keep the column count true.
test("a tiny width and supplementary kana are measured", () => {
  expect(textWidth("\u{1b000}\u{1b150}\u{1aff0}")).toBe(6);
  const screen = listScreen({ batches: [], roleRuns: [run("r", "active")] }, 2);
  expect(lines(screen, { columns: 2, rows: 10 }).every((line) => textWidth(line) <= 2)).toBe(true);
  expect(() => lines(screen, { columns: 1, rows: 1 })).not.toThrow();
});

// Usefulness: at 40 by 10 the longest answer command shows whole and no screen has more rows.
test("the longest answer command fits or scrolls by rows at 40 by 10", () => {
  const id = "20261226-163613-5beb4dab";
  const key = `task-${"k".repeat(64)}`;
  const decision = `${id}-item-${key}-999-0123abcd-89abcdef`;
  const command = `agent-loop batch answer --batch ${id} --decision ${decision} --option abandon`;
  const target = loop(key, "needs-owner", {
    pr: 9,
    reason: "unverified-steps",
    decision: {
      id: decision,
      state: "pending",
      options: [{ key: "abandon", label: "Stop the loop as failed and keep its work tree" }],
      recommended: "abandon",
      command,
      followUp: `agent-loop batch resume --batch ${id}`,
    },
  });
  const screen = loopScreen(batch(id, "waiting", [target]), target);
  const rowCount = (out) =>
    out.reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line) / 40)), 0);
  let whole = false;
  const seen = new Set();
  for (let offset = 0; offset < 30; offset += 1) {
    const { lines: out } = frame(screen, { cursor: 0, offset, columns: 40, rows: 10 });
    expect(rowCount(out)).toBeLessThanOrEqual(10);
    whole ||= out.includes(command);
    for (const line of out) seen.add(line);
  }
  expect(whole).toBe(true);
  expect([...seen].join("\n")).toContain("agent-loop batch resume --batch");
});

// Usefulness: a next step taller than the window scrolls by rows, so no part of it is lost.
test("a next step taller than the window scrolls by rows", () => {
  const next = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
  const screen = roleScreen(run("r", "stale", { next }));
  let text = "";
  let previous = -1;
  for (let offset = 0; ; offset += 1) {
    const drawn = frame(screen, { cursor: 0, offset, columns: 40, rows: 10 });
    if (drawn.offset === previous) break;
    previous = drawn.offset;
    const body = drawn.lines.slice(2, -2);
    expect(body.length).toBeLessThanOrEqual(6);
    text += offset === 0 ? body.join("") : body.at(-1);
  }
  expect(text).toBe(`Next: ${next}`);
});

// Usefulness: a command of a stopped batch never pushes a 40 by 10 screen past its rows.
test("a stopped batch screen stays within 40 by 10", () => {
  const id = "b".repeat(128);
  const out = lines(batchScreen(batch(id, "stale", done(10)), 40), { columns: 40, rows: 10 });
  const rows = out.reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line) / 40)), 0);
  expect(rows).toBeLessThanOrEqual(10);
  expect(out[1]).toBe(`agent-loop batch resume --batch ${id}`);
});

// Usefulness: the state word of every state line shows however long the names before it are.
test("the state word comes first when the names before it do not fit", () => {
  const id = "20261226-163613-5beb4dab";
  const key = `task-${"k".repeat(64)}`;
  const long = loop(key, "running");
  const target = batch(id, "interrupted", [long, loop("5", "succeeded", { pr: 3 })]);
  for (const columns of [80, 40]) {
    const size = { columns };
    const drawn = lines(batchScreen(target, columns), size);
    const [first, second] = drawn.filter((line) => /^[ >] /.test(line));
    expect(first).toMatch(/^> > running {2}task-k+\.\.\.$/);
    expect(second).toBe("  + done  5  PR #3");
    expect(lines(loopScreen(target, long, columns), size)[0]).toMatch(
      /^> running · task-k+\.\.\.$/,
    );
  }
  const listed = lines(listScreen({ batches: [target], roleRuns: [] }, 40), { columns: 40 });
  expect(listed[2]).toMatch(/^> ! batch {2}interrupted {2}20261226/);
  const gone = batch(`${id}-${id}`, "unreadable", []);
  const unread = lines(listScreen({ batches: [gone], roleRuns: [] }, 40), { columns: 40 });
  expect(unread[2]).toMatch(/^> ! batch {2}unreadable {2}20261226/);
  const role = run("r", "stale", { repo: "a-repository-with-a-very-long-name" });
  expect(lines(roleScreen(role, 40), { columns: 40 })[0]).toMatch(
    /^! stale · role · a-repository.*\.\.\.$/,
  );
  const listedRole = lines(listScreen({ batches: [], roleRuns: [role] }, 40), { columns: 40 });
  expect(listedRole[2]).toMatch(/^> ! role {3}stale {2}a-repository/);
});

// Usefulness: a character that the width table misjudges never adds a row.
test("row counts hold for characters that the width table takes as narrow", () => {
  expect(textWidth("\ufe10\ufe19")).toBe(4);
  const repo = "\u2600".repeat(40);
  const role = run("r", "stale", { repo, next: "\u2600".repeat(200) });
  const listed = lines(listScreen({ batches: [], roleRuns: [role] }, 80), { columns: 80 });
  expect(listed[2]).toMatch(/^> ! role {3}stale {2}/);
  const screen = roleScreen(role, 40);
  for (let offset = 0; offset < 20; offset += 1) {
    const drawn = frame(screen, { cursor: 0, offset, columns: 40, rows: 10 });
    const rows = drawn.lines.reduce((sum, line, i) => {
      const most = [...line].reduce((all, char) => all + (char.charCodeAt(0) < 0x7f ? 1 : 2), 0);
      return sum + (drawn.wraps.has(i) ? Math.max(1, Math.ceil(most / 40)) : 1);
    }, 0);
    expect(rows).toBeLessThanOrEqual(10);
  }
});

// Requirement: the loop screen names the manual step of a pending decision (issue #2665).
test("a loop screen shows the step before resume", () => {
  const target = loop(7, "needs-owner", {
    decision: {
      id: "d1",
      state: "pending",
      reason: "the work tree is not clean",
      step: "Move the uncommitted changes out of the work tree.",
      options: [{ key: "resume", label: "Resume the loop" }],
      recommended: "resume",
    },
  });
  const text = lines(loopScreen(batch("b1", "waiting", [target]), target, 80), {
    columns: 80,
  }).join("\n");
  expect(text).toContain("Before resume: Move the uncommitted changes out of the work tree.");
});
