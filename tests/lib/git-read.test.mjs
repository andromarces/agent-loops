import { expect, test, vi } from "vite-plus/test";
import {
  readBranch,
  readHeadBranch,
  readTopLevel,
  readWorkTreeList,
  SnapshotError,
  stripLf,
  withGitIdentityReads,
  workTreeReadFailure,
} from "../../src/lib/git-read.mjs";

// Usefulness: the top-level read keeps a trailing space and a carriage return — no real-path case runs on Windows.
test("readTopLevel keeps a trailing space and a carriage return", async () => {
  const options = [];
  const read = async (cwd, args, readOptions) => {
    options.push(readOptions);
    return { exitCode: 0, stdout: "/work/repo \r\n", stderr: "" };
  };

  const result = await readTopLevel("/work", { read, timeoutMs: 1 });

  expect(result.stdout).toBe("/work/repo \r");
  expect(options).toEqual([{ timeoutMs: 1, stripFinalNewline: false }]);
});

// Usefulness: verifies the shared branch read hands the caller options to the reader and returns its detached result (#1889).
test("readBranch passes the caller options and returns its detached result", async () => {
  const calls = [];
  const git = async (cwd, args, options) => {
    calls.push({ cwd, args, options });
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const branch = await readBranch(git, "/work", {
    detached: null,
    allowExit: [0, 1],
    env: { GIT_OPTIONAL_LOCKS: "0" },
    stripFinalNewline: false,
    strip: stripLf,
  });

  expect(branch).toBeNull();
  expect(calls).toEqual([
    {
      cwd: "/work",
      args: ["symbolic-ref", "--short", "-q", "HEAD"],
      options: {
        allowExit: [0, 1],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        stripFinalNewline: false,
      },
    },
  ]);
});

// Usefulness: verifies the shared branch read keeps the readHeadBranch trim and empty detached result (#1889).
test("readHeadBranch trims the name and returns an empty string for a detached head", async () => {
  let call = 0;
  const git = async () => {
    call += 1;
    return { exitCode: call === 1 ? 0 : 1, stdout: " main \n", stderr: "" };
  };

  await expect(readHeadBranch(git, "/work")).resolves.toBe("main");
  await expect(readHeadBranch(git, "/work")).resolves.toBe("");
});

// Usefulness: verifies a canceled identity read is not shared, so a later caller runs its own read.
test("a canceled identity read is not shared with a later caller", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const read = async () => {
    const call = ++calls;
    if (call === 1) {
      await gate;
      throw new SnapshotError("git rev-parse was canceled", { isCanceled: true });
    }
    return { exitCode: 0, stdout: "/work/repo\n", stderr: "" };
  };

  await withGitIdentityReads(async () => {
    const first = readTopLevel("/work", { read });
    const second = readTopLevel("/work", { read });
    release();
    await expect(first).rejects.toMatchObject({ isCanceled: true });
    await expect(second).resolves.toMatchObject({ stdout: "/work/repo" });
  });
  expect(calls).toBe(2);
});

/** A list read that Git refuses with `exitCode`, as a failed `-z` read does. */
const refusedList = (exitCode) => async () => {
  throw Object.assign(new Error("list failed"), { exitCode });
};

// Usefulness: verifies a Git below 2.36.0 is named with the minimum and the feature, for each vendor
// version form (#2545). Not redundant: the caller tests use one plain version.
test("a refused list names each Git version below 2.36.0", async () => {
  const versions = ["2.25.1", "2.35.1.windows.2", "2.24.3 (Apple Git-128)", "2.9.0", "1.99.0"];
  for (const version of versions) {
    const read = readWorkTreeList(refusedList(129), async () => `git version ${version}\r\n`);
    await expect(read).rejects.toMatchObject({
      message: `git worktree list -z needs Git 2.36.0 or later, and the installed version is ${version}`,
      exitCode: 129,
    });
  }
});

// Usefulness: verifies the list error stays when the version read fails, times out, does not parse,
// or gives 2.36.0 or later (#2545). Not redundant: the case above covers only the older versions.
test("a refused list keeps its error without an older Git version", async () => {
  const readers = [
    async () => "git version 2.36.0\n",
    async () => "git version 2.56.1.windows.1\n",
    async () => "git version 3.0.0\n",
    async () => "",
    async () => "git version unknown\n",
    async () => {
      throw new Error("git version failed (exit 1)");
    },
    async () => {
      throw new SnapshotError("git version timed out after 60000 ms");
    },
  ];
  for (const readVersion of readers) {
    await expect(readWorkTreeList(refusedList(129), readVersion)).rejects.toThrow(/^list failed$/);
  }
});

// Usefulness: verifies only the usage exit code starts a version read (#2545). Not redundant: the
// cases above all use exit code 129.
test("a successful or otherwise failed list reads no Git version", async () => {
  let reads = 0;
  const readVersion = async () => {
    reads += 1;
    return "git version 2.25.1\n";
  };

  await expect(readWorkTreeList(async () => "listed", readVersion)).resolves.toBe("listed");
  for (const exitCode of [1, 128, undefined]) {
    await expect(readWorkTreeList(refusedList(exitCode), readVersion)).rejects.toThrow(
      /^list failed$/,
    );
  }
  expect(reads).toBe(0);
});

// Usefulness: verifies a timed-out list with exit code 129 keeps its own error and reads no Git
// version (#2640). Not redundant: every other exit 129 case is a completed read.
test("a timed-out refused list reads no Git version", async () => {
  const late = Object.assign(new Error("list failed"), { exitCode: 129, timedOut: true });
  const readVersion = vi.fn(async () => "git version 2.25.1\n");

  await expect(
    readWorkTreeList(async () => {
      throw late;
    }, readVersion),
  ).rejects.toBe(late);
  expect(readVersion).not.toHaveBeenCalled();
});

// Usefulness: verifies a canceled version read rejects with its cancel error, not the list error
// (#2545). Not redundant: the failed reads above keep the list error.
test("a canceled version read rejects as a cancel", async () => {
  const read = readWorkTreeList(refusedList(129), async () => {
    throw new SnapshotError("git version was canceled", { isCanceled: true });
  });

  await expect(read).rejects.toMatchObject({ isCanceled: true });
});

const BRANCH_READ = ["rev-parse", "--abbrev-ref", "HEAD"];
const BRANCH_FAILURE = "the work tree read failed: git rev-parse --abbrev-ref HEAD";

// Usefulness: verifies the reason names the whole command and how it ended, a missing exit code included (#2542).
test.each([
  [{ exitCode: 1, stderr: "" }, "exit 1"],
  [{ exitCode: 3221225794, stderr: "" }, "exit 3221225794"],
  [{ exitCode: 128, stderr: "fatal: bad\n" }, "exit 128: fatal: bad"],
  [{ exitCode: 0, timedOut: true, stderr: "" }, "timed out"],
  [{ exitCode: undefined, stderr: "" }, "ended with no exit code"],
  // Issue #2662: a canceled read says so, also with exit 0, and a timeout wins. No other row cancels.
  [{ exitCode: 0, isCanceled: true, stderr: "" }, "was canceled"],
  [{ exitCode: undefined, isCanceled: true, stderr: "" }, "was canceled"],
  [{ exitCode: 0, isCanceled: true, timedOut: true, stderr: "" }, "timed out"],
])("workTreeReadFailure names the read and its end %o", (result, end) => {
  expect(workTreeReadFailure(BRANCH_READ, result)).toBe(`${BRANCH_FAILURE} ${end}`);
});

// Usefulness: verifies multi-line stderr stays on one line and passes the caller mask per line (#2542).
test("workTreeReadFailure keeps stderr on one line and applies the mask to each line", () => {
  const reason = workTreeReadFailure(
    BRANCH_READ,
    { exitCode: 128, stderr: "error: one\r\nfatal: url\n" },
    { mask: (line) => line.replace("url", "<remote>") },
  );

  expect(reason).toBe(`${BRANCH_FAILURE} exit 128: error: one fatal: <remote>`);
});

// Usefulness: verifies redaction comes before the length bound, so a secret at the cut never leaks in part (#2542).
test("workTreeReadFailure redacts a secret and then bounds the stderr", () => {
  const secret = "s3cr3t-value-0123456789";
  vi.stubEnv("GIT_READ_TEST_TOKEN", secret);
  try {
    const prefix = "x".repeat(190);
    const reason = workTreeReadFailure(BRANCH_READ, {
      exitCode: 128,
      stderr: `${prefix}${secret}${"y".repeat(500)}`,
    });

    expect(reason).not.toContain(secret.slice(0, 6));
    expect(reason).toContain("[redacted");
    expect(reason).toHaveLength(`${BRANCH_FAILURE} exit 128: `.length + 200);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Issue #2662: the rule for a masked call leaves a call with no mask alone. No other test pins that.
test.each([
  [
    "AUTH_BASE_URL",
    "https://host.example\n",
    "fatal: https://host.example/r",
    "fatal: [redacted:AUTH_BASE_URL]/r",
  ],
  [
    "CREDENTIALS",
    "synthetic-2662-first\nsynthetic-2662-second\n",
    "fatal: synthetic-2662-first\nsynthetic-2662-second",
    "fatal: [redacted:CREDENTIALS]",
  ],
  [
    "AGENT_LOOP_DUMMY_TOKEN",
    "token=[redacted:token]",
    "fatal: https://raw.githubusercontent.com/o/r/f?token=synthetic-2662",
    "fatal: https://raw.githubusercontent.com/o/r/f?[redacted:AGENT_LOOP_DUMMY_TOKEN]",
  ],
])("workTreeReadFailure with no mask keeps the %s marker", (name, value, stderr, text) => {
  vi.stubEnv(name, value);
  try {
    const reason = workTreeReadFailure(BRANCH_READ, { exitCode: 128, stderr });

    expect(reason === `${BRANCH_FAILURE} exit 128: ${text}`).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a space-start URL rest after a named marker is dropped.
test("workTreeReadFailure drops a space-start URL rest after a named marker", () => {
  const token = "SYNTHETIC_2690_TOKEN";
  const secret = "https://raw.githubusercontent.com/o/r/f";
  vi.stubEnv("SYNTH_SECRET_2690", secret);
  try {
    const reason = workTreeReadFailure(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { exitCode: 128, stderr: "fatal: '" + secret + " ?token=" + token + "&x=1'" },
      { mask: (line) => line.replace(/https:\/\/[^\s']+/g, "<remote>") },
    );
    expect(!reason.includes(token) && !reason.includes("raw.githubusercontent.com")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a quote-start URL rest after a named marker is dropped.
test("workTreeReadFailure drops a quote-start URL rest after a named marker", () => {
  const token = "SYNTHETIC_2690_TOKEN";
  const secret = "https://raw.githubusercontent.com/o/r/f";
  vi.stubEnv("SYNTH_SECRET_2690", secret);
  try {
    const reason = workTreeReadFailure(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { exitCode: 128, stderr: "fatal: '" + secret + "'?token=" + token + "&x=1" },
      { mask: (line) => line.replace(/https:\/\/[^\s']+/g, "<remote>") },
    );
    expect(!reason.includes(token) && !reason.includes("raw.githubusercontent.com")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a space-start URL rest after a [*] marker is dropped.
test("workTreeReadFailure drops a space-start URL rest after a star marker", () => {
  const token = "SYNTHETIC_2690_TOKEN";
  const secret = "https://raw.githubusercontent.com/o/r/f";
  vi.stubEnv("SYNTH_SECRET_2690", secret);
  vi.stubEnv("SYNTH_TOKEN_X_2690", "redacted:SYNTH_SECRET_2690");
  try {
    const reason = workTreeReadFailure(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { exitCode: 128, stderr: "fatal: '" + secret + " ?token=" + token + "&x=1'" },
      { mask: (line) => line.replace(/https:\/\/[^\s']+/g, "<remote>") },
    );
    expect(!reason.includes(token) && !reason.includes("raw.githubusercontent.com")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a quote-start URL rest after a [*] marker is dropped.
test("workTreeReadFailure drops a quote-start URL rest after a star marker", () => {
  const token = "SYNTHETIC_2690_TOKEN";
  const secret = "https://raw.githubusercontent.com/o/r/f";
  vi.stubEnv("SYNTH_SECRET_2690", secret);
  vi.stubEnv("SYNTH_TOKEN_X_2690", "redacted:SYNTH_SECRET_2690");
  try {
    const reason = workTreeReadFailure(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { exitCode: 128, stderr: "fatal: '" + secret + "'?token=" + token + "&x=1" },
      { mask: (line) => line.replace(/https:\/\/[^\s']+/g, "<remote>") },
    );
    expect(!reason.includes(token) && !reason.includes("raw.githubusercontent.com")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Requirement: a final line break in the secret keeps the rest guard.
test("workTreeReadFailure drops a URL rest when the secret ends in a line break", () => {
  const token = "SYNTHETIC_2690_TOKEN";
  const secret = "https://raw.githubusercontent.com/o/r/f";
  vi.stubEnv("SYNTH_SECRET_2690", secret + "\n");
  try {
    const reason = workTreeReadFailure(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { exitCode: 128, stderr: "fatal: '" + secret + " ?token=" + token + "&x=1'" },
      { mask: (line) => line.replace(/https:\/\/[^\s']+/g, "<remote>") },
    );
    expect(!reason.includes(token) && !reason.includes("raw.githubusercontent.com")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});
