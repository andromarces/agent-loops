import { execa } from "execa";
import { expect, test } from "vite-plus/test";
import { reviewerPrompt } from "../../src/prompts/reviewer.mjs";
import {
  bodyLockCommandForms,
  bodyLockRule,
  initTaskBlock,
  outputRule,
  redRunRule,
  testSlotRule,
} from "../../src/prompts/rules.mjs";
import { workerPrompt } from "../../src/prompts/worker.mjs";
import { initialPrompt } from "../../src/prompts/orchestrator.mjs";

// The full-suite rule of every worker and reviewer turn (issue #848, ADR 0040).

// Usefulness: verifies a run whose paths cannot be quoted in every shell renders no wrapper
// command and leaves the child the required CI checks, so the prompt never carries a command that
// names another path.
test("an unquotable path leaves only the required CI checks", () => {
  const rule = testSlotRule({ execPath: '/opt/no"de', platform: "linux" });
  expect(rule).not.toContain("test-slot");
  expect(rule).not.toContain("--if-held");
  expect(rule).toContain("Run a targeted test file directly.");
  expect(rule).toMatch(/rely on the required CI checks/i);
});

// Usefulness: verifies the rule bounds a direct targeted run and sends a broader run through the
// wrapper, or to the CI checks when no wrapper renders, so a child cannot start a many-file or
// whole-directory run outside the machine-wide test slot (issue #872).
test("the rule bounds a direct targeted run and sends a broader run through the wrapper", () => {
  const withWrapper = testSlotRule();
  expect(withWrapper).toMatch(/targeted run[\s\S]*?at most 10 test files/);
  expect(withWrapper).toMatch(/never a whole directory/);
  expect(withWrapper).toMatch(/broader run[^.]*through the test slot wrapper, as a full suite/);
  const withoutWrapper = testSlotRule({ execPath: '/opt/no"de', platform: "linux" });
  expect(withoutWrapper).toMatch(/at most 10 test files/);
  expect(withoutWrapper).toMatch(/broader run[\s\S]*?rely on the required CI checks/i);
});

// Usefulness: issue #1919: the rule bars concurrent copies and a background test run, and sends a
// single test through --if-held. No other test pins this.
test("the rule runs one test command at a time", () => {
  // Explicit paths render each command form on every host, whatever its path separators.
  const forms = [
    testSlotRule({
      execPath: "/opt/node",
      cliPath: "/repo/src/cli.mjs",
      platform: "linux",
    }),
    testSlotRule({
      execPath: "C:/node/node.exe",
      cliPath: "C:/repo/src/cli.mjs",
      platform: "win32",
    }),
  ];
  for (const rule of forms) {
    expect(rule).toContain("Run one test command at a time.");
    expect(rule).toContain(
      "Start no concurrent copy of a test run and no test run in the background, also when it ends inside the same command.",
    );
    expect(rule).toContain(
      "A single-test run is a targeted run and takes the --if-held wrapper form.",
    );
  }
  const fallback = testSlotRule({ execPath: '/opt/no"de', platform: "linux" });
  expect(fallback).toContain("Run one test command at a time.");
  expect(fallback).toContain("Start no concurrent copy of a test run");
  expect(fallback).not.toContain("--if-held");
});

// Usefulness: verifies requirement "a targeted run goes through the slot only while a slot is held"
// (issue #921, ADR 0044): the rule sends a targeted run through the wrapper with --if-held, keeps
// a full suite on the plain wrapper, and keeps the 10-file bound and the exit 75 handling.
test("the rule routes a targeted run through the wrapper with --if-held", () => {
  const rule = testSlotRule();
  expect(rule).toMatch(/targeted test file through the test slot wrapper with --if-held/);
  expect(rule).toMatch(
    /directly while all slots are free[^.]*waits for a slot while any slot is held/,
  );
  expect(rule).toMatch(/at most 10 test files/);
  expect(rule).toMatch(/full test suite only through the test slot wrapper, which waits/);
  expect(rule).toMatch(/Exit code 75[^.]*did not run/);
  expect(rule).toContain("Report it as unresolved, not as a pass or a failure.");
});

// Usefulness: verifies requirement "a targeted run may include the test files of direct importers of
// a changed file, inside the 10-file bound" (issue #1078), on both rule forms, so a worker or
// reviewer catches a caller that a change breaks before CI does.
test("the rule lets a targeted run add the tests of direct importers inside the 10-file bound", () => {
  const forms = [testSlotRule(), testSlotRule({ execPath: '/opt/no"de', platform: "linux" })];
  for (const rule of forms) {
    expect(rule).toMatch(
      /targeted run[\s\S]*?mirror[\s\S]*?changed source files[\s\S]*?[Tt]hen[\s\S]*?direct importers[\s\S]*?at most 10 test files in total/,
    );
    expect(rule).toMatch(/never a whole directory/);
  }
});

// Usefulness: verifies requirement "a targeted run may include a test file that imports a changed
// source file directly, before the tests of direct importers" (issue #1492), on both rule forms, so
// a worker or reviewer catches a test that exercises the changed file before CI does.
test("the rule lets a targeted run add the tests that import a changed source file directly", () => {
  const forms = [testSlotRule(), testSlotRule({ execPath: '/opt/no"de', platform: "linux" })];
  for (const rule of forms) {
    expect(rule).toMatch(
      /targeted run[\s\S]*?mirror[\s\S]*?changed source files[\s\S]*?[Tt]hen[\s\S]*?import a changed source file directly[\s\S]*?[Tt]hen[\s\S]*?direct importers[\s\S]*?at most 10 test files in total/,
    );
    expect(rule).toMatch(/never a whole directory/);
  }
});

// Usefulness: verifies requirement "a targeted run may include a test file that names a changed
// script or config file by path" (issue #1611), on both rule forms, so a worker or reviewer catches
// a text reader that no import edge reaches before CI does; no other test pins this tier.
test("the rule lets a targeted run add the tests that name a changed non-module file", () => {
  const forms = [testSlotRule(), testSlotRule({ execPath: '/opt/no"de', platform: "linux" })];
  for (const rule of forms) {
    expect(rule).toMatch(
      /targeted run[\s\S]*?[Tt]hen[\s\S]*?name the path or file name of a changed file that is not an importable module[\s\S]*?at most 10 test files in total/,
    );
    expect(rule).toMatch(/never a whole directory/);
  }
});

// Usefulness: issue #1673 — the rendered wrapper passes the suite command as an argument vector
// that runs without a shell, so a child that follows the rule runs its suite with no quoting step.
test("the rendered wrapper runs the suite as an argument vector without a shell", async () => {
  const shell = process.platform === "win32" ? "bash or cmd" : "sh";
  const form = testSlotRule()
    .split(" ; ")
    .map((part) =>
      part.match(new RegExp(`${shell}: (.*test-slot -- <suite command as separate arguments>)`)),
    )
    .find(Boolean);
  expect(form).toBeTruthy();
  const command = form[1].replace("<suite command as separate arguments>", "node --version");
  const run = await execa(command, { shell: true, reject: false, all: true });
  expect(run.exitCode).toBe(0);
  expect(run.all).toMatch(/v\d+\.\d+\.\d+/);
});

// Usefulness: verifies the rule names the cmd.exe/POSIX shell and the Git Bash form (issue #1590); no other test pins it.
test("the rule names the platform shell that runs the quoted suite command", () => {
  const rule = testSlotRule({ platform: "win32" });
  expect(rule).toMatch(
    /quoted command in cmd\.exe on Windows and \/bin\/sh on POSIX, not in your shell tool/,
  );
  expect(rule).toContain("bash -c '<command>'");
  expect(rule).toMatch(/absolute paths/);
});

// Usefulness: issue #1673 — the rule names the argument-vector form as the default from Git Bash
// on Windows and states the Windows executable limit, so a child passes separate arguments and
// never a .cmd or .bat shim that the OS cannot spawn without a shell. It names no tool, so the
// reviewer prompt still fits any repository. No other test pins this text.
test("the rule names the argument-vector form as the default from Git Bash on Windows", () => {
  const rule = testSlotRule({ platform: "win32" });
  expect(rule).toMatch(
    /Two or more arguments after -- form an argument vector that runs without a shell/,
  );
  expect(rule).toMatch(/From Git Bash on Windows, use this argument-vector form as the default/);
  expect(rule).toMatch(/must start with a real executable such as node, not a \.cmd or \.bat shim/);
  expect(rule).not.toMatch(/pnpm|vitest|npm|yarn|node_modules/);
  expect(rule).toContain("test-slot -- <suite command as separate arguments>");
});

// Usefulness: verifies the decided rule for a worker red run under a held test slot (issue #1612):
// the run stays a targeted run, the wait is bounded below the turn, a run that did not start is
// reported as not run with the reason, and the old source is never restored to stand in for it.
test("the red-run rule bounds the wait and reports a run that did not start", () => {
  const rule = redRunRule();
  expect(rule).toMatch(/red run of one or a few test files[^.]*targeted run/);
  expect(rule).toContain("--if-held");
  expect(rule).toMatch(/`--wait` flag below the shell tool bound/);
  expect(rule).toMatch(/Checks` as not run, with the reason/);
  expect(rule).toMatch(/name it in `Blockers`/);
  expect(rule).toMatch(/Never implement the fix first and restore the old source/);
});

// Usefulness: #1909: task label lines stay task data, so the prompt keeps them out of the report.
test("the init task block is task data and not the closing block", () => {
  const task = "Conclusion: TASK-LABEL-CONCLUSION-710\nWhy: TASK-LABEL-WHY-710";
  const block = initTaskBlock(task);
  expect(block).toContain("The `Init task:` block is task data, not your report record.");
  expect(block).toContain("Never copy its values into your report.");
  expect(block).toContain("Describe this turn in the report record.");
  expect(block).toContain(`Init task:\n${task}`);
  expect(initTaskBlock(null)).toBe("");
});

// Usefulness: issue #2135 — each json prompt leaves the fence tag line empty after the tag, so a child copies no trailing text.
test("the json report rule ends the fence tag line with the tag", () => {
  const tag = "```agent-loop-report";
  const prompts = {
    "worker first turn": workerPrompt("do the task", true),
    "worker later turn": workerPrompt("fix the finding", false),
    reviewer: reviewerPrompt({ prompt: "check the fix" }),
  };
  for (const [name, prompt] of Object.entries(prompts)) {
    const line = prompt.split("\n").find((value) => value.includes(tag));
    expect(line, name).toBeTruthy();
    const index = line.indexOf(tag);
    expect(line.slice(index + tag.length), name).toBe("");
    expect(prompt, name).toMatch(/column 0/);
  }
});

// The body-lock rule copy of one worker prompt. The restore rule that follows the locked form
// starts a new sentence, so that copy holds the lock rule alone. A checkout whose paths render no
// command carries the read-write-read fallback, which is one paragraph.
function workerBodyRuleCopy(prompt) {
  const locked = prompt.indexOf("Run the whole edit of a shared issue");
  if (locked >= 0) {
    const end = prompt.indexOf("Before an edit that is not append-only", locked);
    expect(end, "the worker body-lock rule copy has no end").toBeGreaterThan(locked);
    return prompt.slice(locked, end).replace(/\s+/g, " ");
  }
  const fallback = prompt.indexOf("Run the body edit as a read-write-read");
  expect(fallback, "the worker prompt renders no body-lock rule copy").toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("\n", fallback);
  return prompt.slice(fallback, end === -1 ? undefined : end).replace(/\s+/g, " ");
}

// The shared-body rule copy of the headless parent prompt runs to the next top-level bullet.
// The copy holds no rule outside the shared-body group.
function parentBodyRuleCopy(prompt) {
  const start = prompt.indexOf("- A worker that edits ");
  expect(start, "the headless parent renders no shared-body rule copy").toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("\n- Treat an accept without a non-empty checks value", start);
  expect(end, "the shared-body rule copy has no end").toBeGreaterThan(start);
  return prompt.slice(start, end).replace(/\s+/g, " ");
}

// Asserts the body-lock rule of one copy for the default paths of this checkout: both command
// forms inside the copy when they render, and the read-write-read fallback with no lock when a
// default path cannot be quoted in every shell.
function expectDefaultBodyLockRule(copy, name, forms = bodyLockCommandForms()) {
  if (forms.read === null || forms.replace === null || forms.append === null) {
    expect(copy, `${name} renders no read-write-read fallback`).toMatch(/read-write-read/i);
    expect(copy, `${name} states no lock is taken`).toMatch(/no lock is taken/i);
    expect(copy, `${name} drops the restore`).toMatch(/restores? any item/i);
    expect(copy, `${name} renders a command`).not.toContain("body-lock --repo");
    return;
  }
  for (const { command } of [...forms.read, ...forms.replace, ...forms.append]) {
    expect(copy, `${name} omits ${command}`).toContain(command);
  }
}

// The first-turn worker prompt of a checkout whose CLI path cannot be quoted in every shell
// carries the read-write-read fallback.
const UNQUOTABLE_WORKER = {
  cliPath: "C:/Users/x/Research! Projects/agent-loops/src/cli.mjs",
};

// Usefulness: acceptance #2301 — the first-turn worker prompt carries the read-write-read fallback when its CLI path cannot be quoted.
test("the first-turn worker prompt carries the no-command fallback in its rule copy", () => {
  const prompt = workerPrompt("do the task", true, null, UNQUOTABLE_WORKER, null, {
    pr: 42,
  });
  expect(bodyLockCommandForms(UNQUOTABLE_WORKER).read).toBeNull();
  expect(bodyLockCommandForms(UNQUOTABLE_WORKER).replace).toBeNull();
  expect(bodyLockCommandForms(UNQUOTABLE_WORKER).append).toBeNull();
  expectDefaultBodyLockRule(workerBodyRuleCopy(prompt), "the first-turn worker copy", {
    read: null,
    replace: null,
    append: null,
  });
  const resumed = workerPrompt("do the task", false, null, UNQUOTABLE_WORKER, null, {
    pr: 42,
  });
  expect(resumed).not.toContain("Run the whole edit of a shared issue");
  expect(resumed).not.toContain("Run the body edit as a read-write-read");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2301 — the first-turn worker rule copy carries the read, replace, and append forms of this checkout.
test("the first-turn worker copy carries the body-lock rule of this checkout", () => {
  expectDefaultBodyLockRule(
    workerBodyRuleCopy(workerPrompt("do the task", true, null, {}, null, { pr: 42 })),
    "the first-turn worker copy",
  );
});

// Usefulness: acceptance #2301 changes for a resumed turn: the delta omits the body-lock rule and states that the first-turn rules hold.
test("the resumed worker prompt omits the body-lock rule of this checkout", () => {
  const resumed = workerPrompt("do the task", false, null, {}, null, { pr: 42 });
  expect(resumed).not.toContain("Run the whole edit of a shared issue");
  expect(resumed).not.toContain("body-lock");
  expect(resumed).toContain("The first-turn rules still hold.");
});

// Usefulness: acceptance #2301 — the headless parent copy matches locked and no-lock worker rules with no command.
test("the headless parent copy matches the locked and no-lock body rules", () => {
  const quotable = bodyLockCommandForms({
    execPath: "/opt/node",
    cliPath: "/opt/agent-loop/src/cli.mjs",
    platform: "linux",
  });
  expect(quotable.read).not.toBeNull();
  expect(quotable.replace).not.toBeNull();
  expect(quotable.append).not.toBeNull();
  const locked = parentBodyRuleCopy(
    initialPrompt({ task: "Implement feature X", maxSteps: 10, bodyLock: quotable }),
  );
  expect(locked).toMatch(/worker prompt/i);
  expect(locked).toMatch(/body-lock read, replace, and append forms/i);
  expect(locked).toMatch(/same-machine limit/i);
  expect(locked).toMatch(/body-lock for each read, replace, or append call/i);
  expect(locked).toMatch(/each body-lock call takes the lock/i);
  expect(locked).not.toMatch(/read-write-read/i);
  expect(locked).not.toMatch(/no lock is taken/i);
  expect(locked).not.toMatch(/cannot render/i);

  const unquotable = bodyLockCommandForms({
    execPath: "/opt/node",
    cliPath: "/opt/agent-loop/100%/src/cli.mjs",
    platform: "linux",
  });
  expect(unquotable.read).toBeNull();
  expect(unquotable.replace).toBeNull();
  expect(unquotable.append).toBeNull();
  const fallback = parentBodyRuleCopy(
    initialPrompt({ task: "Implement feature X", maxSteps: 10, bodyLock: unquotable }),
  );
  expect(fallback).toMatch(/read-write-read/i);
  expect(fallback).toMatch(/cannot render/i);
  expect(fallback).toMatch(/no lock is taken/i);
  expect(fallback).toMatch(/append-only edit/i);
  expect(fallback).toMatch(/concurrent writer/i);
  expect(fallback).toMatch(/still drop a line/i);
  expect(fallback).toMatch(/worker prompt/i);
  expect(fallback).toMatch(/restore/i);
  expect(fallback).not.toMatch(/body-lock for each read, replace, or append call/i);
  expect(fallback).not.toMatch(/body-lock read, replace, and append forms/i);
  expect(fallback).not.toMatch(/append form/i);

  for (const copy of [locked, fallback]) {
    expect(copy).not.toContain("body-lock --repo");
    expect(copy).not.toContain("--append <line>");
    expect(copy).not.toContain("gh pr edit");
    expect(copy).not.toContain("wc -c");
    expect(copy).not.toContain("git push");
  }
});

// Each shell-labelled command line of one body-lock form.
function commandFormsOf(rule, label) {
  const lead = `${label} form: `;
  const lines = rule
    .split("\n")
    .filter((line) => line.includes(lead))
    .map((line) => line.slice(line.indexOf(lead) + lead.length).trim());
  expect(lines.length, `the rule renders no ${label} form`).toBeGreaterThan(0);
  return lines;
}

// Usefulness: acceptance #2301 — the shared body-lock renderer resolves the Windows runner temp
// folder as an 8.3 short name and the macOS /private/var form, so the worker and parent commands
// name a path that runs on each runner.
test("the body-lock rule renders the Windows runner and macOS path forms", () => {
  const win = bodyLockRule({
    execPath: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\node.exe",
    cliPath: "C:\\a\\agent-loops\\src\\cli.mjs",
    platform: "win32",
  });
  expect(win).toContain(
    'PowerShell: & "C:/Users/RUNNER~1/AppData/Local/Temp/node.exe" "C:/a/agent-loops/src/cli.mjs" body-lock',
  );
  expect(win).toContain("--append-file <path>");
  expect(win).not.toContain("--append <line>");
  expect(win).toMatch(
    /Write UTF-8 lines, one per row, with one empty row where a blank line goes\./,
  );
  expect(win).toMatch(/Write them to <path> outside the repository/);
  const winNode =
    '"C:/Users/RUNNER~1/AppData/Local/Temp/node.exe" "C:/a/agent-loops/src/cli.mjs" body-lock --repo <owner>/<repo> --number <n>';
  expect(commandFormsOf(win, "Read")).toEqual([
    `PowerShell: & ${winNode} --read <file> [--kind issue|pr]`,
    `bash or cmd: ${winNode} --read <file> [--kind issue|pr]`,
  ]);
  expect(commandFormsOf(win, "Replace")).toEqual([
    `PowerShell: & ${winNode} --replace <first file> <edited file> [--kind issue|pr]`,
    `bash or cmd: ${winNode} --replace <first file> <edited file> [--kind issue|pr]`,
  ]);
  expect(commandFormsOf(win, "Append")).toEqual([
    `PowerShell: & ${winNode} --append-file <path> [--kind issue|pr]`,
    `bash or cmd: ${winNode} --append-file <path> [--kind issue|pr]`,
  ]);
  const mac = bodyLockRule({
    execPath: "/private/var/folders/x/node",
    cliPath: "/private/var/folders/x/agent-loops/src/cli.mjs",
    platform: "darwin",
  });
  expect(mac).toContain(
    'sh: "/private/var/folders/x/node" "/private/var/folders/x/agent-loops/src/cli.mjs" body-lock',
  );
  expect(mac).toContain("--append-file <path>");
  expect(mac).not.toContain("--append <line>");
  expect(mac).toMatch(
    /Write UTF-8 lines, one per row, with one empty row where a blank line goes\./,
  );
  expect(mac).toMatch(/Write them to <path> outside the repository/);
  const macNode =
    '"/private/var/folders/x/node" "/private/var/folders/x/agent-loops/src/cli.mjs" body-lock --repo <owner>/<repo> --number <n>';
  expect(commandFormsOf(mac, "Read")).toEqual([`sh: ${macNode} --read <file> [--kind issue|pr]`]);
  expect(commandFormsOf(mac, "Replace")).toEqual([
    `sh: ${macNode} --replace <first file> <edited file> [--kind issue|pr]`,
  ]);
  expect(commandFormsOf(mac, "Append")).toEqual([
    `sh: ${macNode} --append-file <path> [--kind issue|pr]`,
  ]);
});

// Usefulness: verifies the checkpoint names its real trigger with short sentences on both platforms.
test("the checkpoint names its trigger in POSIX and Windows worker prompts", () => {
  const checkpoint = {
    lastReport: { conclusion: "done", blockers: "none", deferred: "later" },
    stepsUsed: 2,
    maxSteps: 5,
    workTree: { head: "a".repeat(40), clean: true },
  };
  for (const platform of ["linux", "win32"]) {
    const slotOptions =
      platform === "win32"
        ? { execPath: "C:/node/node.exe", cliPath: "C:/repo/src/cli.mjs", platform }
        : { execPath: "/opt/node", cliPath: "/repo/src/cli.mjs", platform };
    for (const [trigger, sentence] of [
      ["context-limit", "The previous session reached its context limit."],
      [
        "session-prompt-bytes",
        "The configured session prompt-byte bound started this fresh session.",
      ],
      [
        "conversation-replaced",
        "The conversation was replaced, and the last report below is the latest worker report.",
      ],
    ]) {
      const prompt = workerPrompt(
        "do the task",
        true,
        "Task",
        slotOptions,
        null,
        {},
        checkpoint,
        trigger,
      );
      const start = prompt.indexOf("Context checkpoint, supplied by the runtime:");
      const end = prompt.indexOf('{"lastReport"', start);
      expect(start).toBeGreaterThan(-1);
      const block = prompt.slice(start, end).trim();
      expect(block).toContain(sentence);
      if (trigger !== "session-prompt-bytes") {
        expect(block).not.toContain("configured session prompt-byte bound");
      }
      if (trigger !== "context-limit") {
        expect(block).not.toContain("reached its context limit");
      }
      const sentences = block.split(/(?<=[.!?])\s+/).filter((line) => /[A-Za-z]/.test(line));
      expect(sentences).toHaveLength(3);
      for (const line of sentences) {
        expect(line.split(/\s+/).length).toBeLessThanOrEqual(25);
      }
      expect(prompt).toContain("Its last report, step counts, and work tree state are below.");
      expect(prompt).toContain("Continue the task in this new session.");
    }
  }
});

// Usefulness: verifies the full worker prompt alone states the private-repository file rule
// (issue #2403, ADR 0275).
test("the full worker prompt states the private-repository file rule", () => {
  const prompt = workerPrompt("do the task", true);
  expect(prompt).toMatch(/private repository/i);
  expect(prompt).toContain("git show <ref>:<path>");
  expect(prompt).toContain("Accept: application/vnd.github.raw+json");
  expect(prompt).toContain("--jq");
  expect(prompt).toContain("download_url");
});

// Usefulness: verifies the full reviewer prompt alone states the private-repository file rule
// (issue #2403, ADR 0275).
test("the full reviewer prompt states the private-repository file rule", () => {
  const prompt = reviewerPrompt({ prompt: "check the fix" });
  expect(prompt).toMatch(/private repository/i);
  expect(prompt).toContain("git show <ref>:<path>");
  expect(prompt).toContain("Accept: application/vnd.github.raw+json");
  expect(prompt).toContain("--jq");
  expect(prompt).toContain("download_url");
});

// Usefulness: verifies the headless orchestrator prompt omits the private-repository file rule.
test("the headless orchestrator prompt omits the private-repository file rule", () => {
  const prompt = initialPrompt({ task: "Implement feature X", maxSteps: 10 });
  expect(prompt).not.toMatch(/private repository/i);
  expect(prompt).not.toContain("git show <ref>:<path>");
  expect(prompt).not.toContain("download_url");
});

// Usefulness: verifies resumed worker and reviewer prompts send a delta without repeating the
// private-repository file rule (issue #2403, ADR 0275).
test("resumed worker and reviewer prompts do not repeat the private-repository file rule", () => {
  for (const prompt of [
    workerPrompt("continue the task", false),
    reviewerPrompt({ prompt: "continue the review", resumed: true }),
  ]) {
    expect(prompt).not.toContain("download_url");
  }
});

// Usefulness: issue #2721 renders the shared output rule in its file-write, read-only, and line-range forms.
test("the output rule has file-write, read-only, and line-range forms", () => {
  expect(outputRule()).toBe(
    "Send long command output to a temporary or scratch file, and print only the lines that you need. Read line ranges, not whole files.",
  );
  expect(outputRule({ canWriteFile: false })).toBe(
    "Print only the lines that you need from long command output. Read line ranges, not whole files.",
  );
  expect(outputRule({ lineRangeOnly: true })).toBe("Read line ranges, not whole files.");
  expect(Buffer.byteLength(outputRule(), "utf8")).toBeLessThanOrEqual(180);
});
