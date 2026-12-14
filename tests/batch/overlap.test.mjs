import { expect, test } from "vite-plus/test";
import { pageStdout } from "../gh-doubles.mjs";
import { overlapReportOf } from "../../src/batch/overlap.mjs";

const loop = (pr, status = "succeeded") => ({ status, pr });
const json = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const failure = { status: 1, stdout: "", stderr: "no such pull request" };

/**
 * A gh double for the repository read, the changed-file count, the head reads, and the paged file
 * list of a pull request. `fail` refuses a number, `mismatch` reports one changed file more than
 * the list, `afterHeads` and `afterBases` move a revision before the closing read,
 * `repoFailure` fails the repository read, and `url` is the repository URL that read names.
 */
function ghWith(
  files,
  {
    fail = new Set(),
    mismatch = new Set(),
    heads = new Map(),
    afterHeads = new Map(),
    bases = new Map(),
    afterBases = new Map(),
    repoFailure = false,
    url = "https://github.com/o/r",
    states = new Map(),
    stateFailure = new Set(),
  } = {},
) {
  const calls = [];
  const headOf = (pr) => heads.get(pr) ?? `head-${pr}`;
  const baseOf = (pr) => bases.get(pr) ?? `base-${pr}`;
  const gh = async (args) => {
    calls.push(args.join(" "));
    if (
      args[0] === "repo" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("nameWithOwner"))
    ) {
      if (repoFailure) return { status: 1, stdout: "", stderr: "no repository" };
      return json({ nameWithOwner: "o/r", url });
    }
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("changedFiles"))
    ) {
      const pr = Number(args[2]);
      if (fail.has(pr)) return failure;
      const count = (files.get(pr) ?? []).length + (mismatch.has(pr) ? 1 : 0);
      return json({ changedFiles: count, headRefOid: headOf(pr), baseRefOid: baseOf(pr) });
    }
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("headRefOid"))
    ) {
      const pr = Number(args[2]);
      return json({
        headRefOid: afterHeads.get(pr) ?? headOf(pr),
        baseRefOid: afterBases.get(pr) ?? baseOf(pr),
      });
    }
    const state = /^repos\/o\/r\/pulls\/(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && state !== null && args.includes("--hostname")) {
      const pr = Number(state[1]);
      if (stateFailure.has(pr)) return failure;
      return json({
        state: states.get(pr) ?? "open",
        base: { ref: "main" },
        head: { sha: "0123456789abcdef0123456789abcdef01234567" },
      });
    }
    const page = /\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)$/.exec(args[1] ?? "");
    if (args[0] === "api" && page !== null && args[2] === "--include") {
      const pr = Number(page[1]);
      if (fail.has(pr)) return failure;
      const start = (Number(page[2]) - 1) * 100;
      const list = (files.get(pr) ?? []).slice(start, start + 100);
      return { status: 0, stdout: pageStdout(list.map((filename) => ({ filename }))), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, calls };
}

/** `count` paths with one shared path at `index` and a per-prefix name for every other path. */
function filesAt(count, shared, index, prefix) {
  return Array.from({ length: count }, (_, i) => (i === index ? shared : `${prefix}/f${i}.mjs`));
}

// Usefulness: a shared path beyond the first 100 files forms a group, so a truncated first page
// never reads as no overlap.
test("a shared path beyond the first 100 files forms a group", async () => {
  const files = new Map([
    [11, filesAt(205, "src/shared.mjs", 150, "left")],
    [12, filesAt(205, "src/shared.mjs", 150, "right")],
  ]);
  const { gh } = ghWith(files);
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({
    groups: [{ pulls: [11, 12], paths: ["src/shared.mjs"] }],
    incomplete: [],
  });
});

// Usefulness: a chain of shared files is one group that names every shared path, so a member that
// shares no path with the first member is not lost.
test("a chain of shared files forms one group with every common path", async () => {
  const { gh } = ghWith(
    new Map([
      [1, ["a.mjs"]],
      [2, ["a.mjs", "b.mjs"]],
      [3, ["b.mjs"]],
    ]),
  );
  const report = await overlapReportOf({
    loops: [loop(1), loop(2), loop(3)],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({
    groups: [{ pulls: [1, 2, 3], paths: ["a.mjs", "b.mjs"] }],
    incomplete: [],
  });
});

// Usefulness: a batch with no common file reports no group, and a failed loop that names no pull
// request number stays out with no read and no warning.
test("a batch with no common file reports no group", async () => {
  const { gh, calls } = ghWith(
    new Map([
      [1, ["a.mjs"]],
      [2, ["b.mjs"]],
    ]),
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(1), loop(2), { issue: 3, status: "failed", pr: null, prUndeclared: null }],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [] });
  expect(calls.some((call) => call.includes("pr view 3 "))).toBe(false);
  expect(warnings).toEqual([]);
});

// Usefulness: a succeeded loop with no pull request number is named in a warning instead of
// leaving the report silently, so a batch of one pull request never reads as a proved no overlap.
test("a succeeded loop with no pull request number logs a warning", async () => {
  const { gh, calls } = ghWith(new Map([[11, ["a.mjs"]]]));
  const warnings = [];
  const report = await overlapReportOf({
    loops: [{ issue: 7, status: "succeeded", pr: null, prUndeclared: null }, loop(11)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [] });
  expect(calls).toEqual([]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("7");
  expect(warnings[0]).toContain("pull request");
});

// Usefulness: a pull request that the runtime recorded as undeclared is read and grouped, so a
// refused declaration never hides a shared file from the report.
test("an undeclared pull request is read and forms a group", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["src/handler.mjs"]],
      [12, ["src/handler.mjs"]],
    ]),
  );
  const report = await overlapReportOf({
    loops: [
      { status: "succeeded", pr: null, prUndeclared: 11 },
      { status: "succeeded", pr: null, prUndeclared: 12 },
    ],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({
    groups: [{ pulls: [11, 12], paths: ["src/handler.mjs"] }],
    incomplete: [],
  });
});

// Usefulness: a declared pull request wins over an undeclared number, so the read takes the same
// pull request that the merged proof and batch status name.
test("a declared pull request wins over an undeclared number", async () => {
  const { gh, calls } = ghWith(
    new Map([
      [11, ["src/handler.mjs"]],
      [12, ["src/handler.mjs"]],
      [99, ["src/handler.mjs"]],
    ]),
  );
  const report = await overlapReportOf({
    loops: [
      { status: "succeeded", pr: 11, prUndeclared: 99 },
      { status: "succeeded", pr: null, prUndeclared: 12 },
    ],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({
    groups: [{ pulls: [11, 12], paths: ["src/handler.mjs"] }],
    incomplete: [],
  });
  expect(calls.some((call) => call.includes("pr view 99 "))).toBe(false);
});

// Usefulness: a failed file-list read logs a warning, names the pull request as incomplete, and
// leaves out only that pull request, so the other pair still reports its group.
test("a failed file-list read logs a warning and names the pull request incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["a.mjs"]],
      [12, ["a.mjs"]],
      [13, ["a.mjs"]],
    ]),
    { fail: new Set([12]) },
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12), loop(13)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [{ pulls: [11, 13], paths: ["a.mjs"] }], incomplete: [12] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("12");
  expect(warnings[0]).toContain("incomplete");
});

// Usefulness: a list whose length differs from the changed-file count is reported as incomplete
// instead of a silent no group, because the read cannot prove it saw every file.
test("a file list shorter than the changed-file count is incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["a.mjs", "b.mjs"]],
      [12, ["a.mjs"]],
    ]),
    { mismatch: new Set([12]) },
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [12] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("incomplete");
});

// Usefulness: a list at the 3000-file API cap is reported as incomplete, because the API may have
// stopped at the cap and the read cannot prove it saw every file.
test("a file list at the API cap is incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, filesAt(3000, "src/shared.mjs", 2999, "left")],
      [12, filesAt(3000, "src/shared.mjs", 2999, "right")],
    ]),
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [11, 12] });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("3000");
});

// Usefulness: a head that moves between the changed-file count and the end of the paged read makes
// the list incomplete, so a push mid-read never hides a shared path behind a mixed list.
test("a head that moves during the read is incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, filesAt(150, "src/shared.mjs", 120, "left")],
      [12, filesAt(150, "src/shared.mjs", 120, "right")],
    ]),
    { afterHeads: new Map([[11, "moved-head"]]) },
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [11] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("11");
  expect(warnings[0]).toContain("incomplete");
});

// Usefulness: a repeated path makes the list incomplete, because a page from another revision can
// repeat a path and hide the shared one.
test("a repeated path is incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["src/x.mjs", "src/x.mjs", "src/y.mjs"]],
      [12, ["src/z.mjs"]],
    ]),
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [11] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("11");
  expect(warnings[0]).toContain("incomplete");
});

// Usefulness: issue #2300 requires a failed loop's open pull request in the overlap report, so an
// empty list never reads as no overlap while that pull request stays open.
test("a failed loop's open pull request that shares a path forms one group", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["src/shared.mjs"]],
      [12, ["src/shared.mjs", "src/other.mjs"]],
    ]),
  );
  const report = await overlapReportOf({
    loops: [loop(11), loop(12, "failed")],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({
    groups: [{ pulls: [11, 12], paths: ["src/shared.mjs"] }],
    incomplete: [],
  });
});

// Usefulness: a failed loop's pull request whose state read fails is named in `overlapIncomplete`,
// so a failed read never reads as no overlap.
test("a failed loop's unreadable pull request state is named incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, ["src/shared.mjs"]],
      [12, ["src/shared.mjs"]],
    ]),
    { stateFailure: new Set([12]) },
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12, "failed")],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [12] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("12");
  expect(warnings[0]).toContain("incomplete");
});

// Usefulness: a closed or merged pull request of a failed loop stays out of the groups, so a
// covered pull request does not read as open work.
test("a closed or merged pull request of a failed loop stays out of the groups", async () => {
  for (const state of ["closed", "merged"]) {
    const { gh } = ghWith(
      new Map([
        [11, ["src/shared.mjs"]],
        [12, ["src/shared.mjs"]],
      ]),
      { states: new Map([[12, state]]) },
    );
    const report = await overlapReportOf({
      loops: [loop(11), loop(12, "failed")],
      gh,
      repo: "/repo",
      warn: () => {},
    });
    expect(report).toEqual({ groups: [], incomplete: [] });
  }
});

// Usefulness: every REST file-list read names the repository host, so an enterprise repository is
// read from the same host as its pull request metadata.
test("every REST file-list read names the repository host", async () => {
  const { gh, calls } = ghWith(
    new Map([
      [11, ["a.mjs"]],
      [12, ["b.mjs"]],
    ]),
    { url: "https://ghe.example.test/o/r" },
  );
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: () => {},
  });
  expect(report).toEqual({ groups: [], incomplete: [] });
  const fileReads = calls.filter((call) => call.includes("/files"));
  expect(fileReads.length).toBeGreaterThan(0);
  for (const call of fileReads) expect(call.endsWith("--hostname ghe.example.test")).toBe(true);
  for (const call of calls.filter((call) => call.startsWith("pr view"))) {
    expect(call).not.toContain("--hostname");
  }
});

// Usefulness: a failed repository read marks each pull request incomplete with a warning that
// names it, so no pull request leaves the report without a named reason.
test("a failed repository read names every pull request it marks incomplete", async () => {
  const { gh } = ghWith(new Map(), { repoFailure: true });
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [11, 12] });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("11");
  expect(warnings[1]).toContain("12");
});

// Usefulness: a base that moves between the changed-file count and the end of the paged read makes
// the list incomplete, because a merged stacked dependency can change the files with the head and
// count unchanged.
test("a base that moves during the read is incomplete", async () => {
  const { gh } = ghWith(
    new Map([
      [11, filesAt(150, "src/shared.mjs", 120, "left")],
      [12, filesAt(150, "src/shared.mjs", 120, "right")],
    ]),
    { afterBases: new Map([[11, "moved-base"]]) },
  );
  const warnings = [];
  const report = await overlapReportOf({
    loops: [loop(11), loop(12)],
    gh,
    repo: "/repo",
    warn: (message) => warnings.push(message),
  });
  expect(report).toEqual({ groups: [], incomplete: [11] });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("11");
  expect(warnings[0]).toContain("incomplete");
});
