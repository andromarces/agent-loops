import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";
import { afterEach, expect, test } from "vite-plus/test";
import { HARNESS_ORDER } from "../../src/lib/harnesses.mjs";
import { buildTargets } from "../../src/install/targets.mjs";
import { parentInstructionParts } from "../../src/lib/parent-instructions.mjs";
import { rootPath } from "../../src/lib/root-pins.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
import {
  PACKAGE_ROOT,
  makeHome,
  cleanupHomes,
  targetPaths,
  cliInvocation,
  gateCommand,
} from "./install-helpers.mjs";

afterEach(cleanupHomes);

const hasSh = await execa("sh", ["-c", "exit 0"], { reject: false }).then(
  (result) => result.exitCode === 0,
  () => false,
);

// Returns the decoded Node loader source when Muse uses the quote-free base64 form,
// or null when the command carries plain paths.
function museLoaderSource(command) {
  if (!command.startsWith("node -e ")) return null;
  return Buffer.from(command.split(" ").at(-1), "base64").toString("utf8");
}

// Usefulness: verifies the shared `~/.agents/skills` acceptance — the Codex
// skill runs the ancestry check and every later command through the resolved
// CLI invocation, so a Copilot session that inherits CODEX_THREAD_ID cannot
// start a run through it and a Git Bash session without the `agent-loop` shim
// can start a guarded run (#151).
test("the Codex skill requires the harness-check ancestry gate", async () => {
  const home = await makeHome();
  const codex = await targetPaths("codex", home);
  const skill = codex.files.find((file) => file.path.endsWith("SKILL.md")).content;
  expect(skill).toContain(gateCommand("codex"));
  expect(skill).not.toContain("agent-loop harness-check");
  expect(skill).toContain(`\`agent-loop\` command in the instructions as \`${cliInvocation()}\``);
  expect(skill).toContain("exits 3");
  expect(skill).toContain("found no harness ancestor");
  expect(skill).toContain("CODEX_THREAD_ID");
});

// Usefulness: verifies the shared `~/.claude/skills` acceptance — the Claude
// skill runs the ancestry check and every later command through the resolved
// CLI invocation, so an OpenCode session that discovers that folder cannot start
// an unguarded run and a Git Bash session without the `agent-loop` shim can
// start a guarded run (#151).
test("the Claude skill requires the harness-check ancestry gate", async () => {
  const home = await makeHome();
  const claude = await targetPaths("claude", home);
  const skill = claude.files.find((file) => file.path.endsWith("SKILL.md")).content;
  expect(skill).toContain(gateCommand("claude"));
  expect(skill).not.toContain("agent-loop harness-check");
  expect(skill).toContain(`\`agent-loop\` command in the instructions as \`${cliInvocation()}\``);
  expect(skill).toContain("exits 3");
  expect(skill).toContain("found no harness ancestor");
  expect(skill).toContain("CLAUDE_SESSION_ID");
});

// Usefulness: verifies the #1055 acceptance — a Claude Code session did not attach the file
// that an `@` line in the skill body named, so the skill states one read route: the path in full,
// and no `@` line that can fail to attach. The core is expected to fit in one read (#1061), but the
// byte bound of its test is not a token count, so the skill keeps a conditional continuation: when
// a read is capped, read again with an offset until the end of the core. It also sends the parent to
// the reference files that the core names.
test("the Claude skill reads the instructions core in full, continues a capped read, and has no @ line", async () => {
  const home = await makeHome();
  const claude = await targetPaths("claude", home);
  const skill = claude.files.find((file) => file.path.endsWith("SKILL.md")).content;
  const instructions = join(PACKAGE_ROOT, "docs/orchestrator-instructions.md").replaceAll(
    "\\",
    "/",
  );
  expect(skill).not.toMatch(/^@/m);
  expect(skill.replace(/\s+/g, " ")).toContain(`Read \`${instructions}\` in full before acting`);
  expect(skill.replace(/\s+/g, " ")).toMatch(
    /expected to fit in one read, but when a read is capped, read again with an offset until the end of the file/,
  );
  expect(skill.replace(/\s+/g, " ")).toContain(
    "names reference files to read when their conditions hold",
  );
});

// Usefulness: verifies the Codex and Antigravity skills carry the capped-read retry and reference-file rules.
test("the Codex and Antigravity skills continue a capped read and name the reference files", async () => {
  const home = await makeHome();
  for (const harness of ["codex", "antigravity"]) {
    const targets = await targetPaths(harness, home);
    const skill = targets.files
      .find((file) => file.path.endsWith("SKILL.md"))
      .content.replace(/\s+/g, " ");
    expect(skill, harness).toMatch(
      /expected to fit in one read\. When a read is capped, read again with an offset until the end of the file/,
    );
    expect(skill, harness).toContain("names reference files to read when their conditions hold");
  }
});

// Usefulness: verifies the OpenCode acceptance — OpenCode discovers both
// ~/.claude/skills and ~/.agents/skills and lists each shared skill to the
// model, so the model auto-invoked it for an /agent-loop request instead of the
// installed plugin command. Each shared skill sets
// `metadata.opencode/autoinvoke: false`, so OpenCode drops it from the model
// list and the plugin command owns /agent-loop; the shared copies still refuse
// a foreign session through their harness-check gate.
test("the shared skills hide themselves from OpenCode's model list", async () => {
  const home = await makeHome();
  for (const harness of ["claude", "codex"]) {
    const targets = await targetPaths(harness, home);
    const skill = targets.files.find((file) => file.path.endsWith("SKILL.md")).content;
    const frontmatter = skill.split("---", 3)[1] ?? "";
    expect(frontmatter, `${harness} frontmatter`).toContain("opencode/autoinvoke: false");
  }
});

// Usefulness: verifies the same #151 acceptance for the Antigravity skill — the
// gate and the later commands use the resolved CLI invocation, and the skill
// names a check that cannot run without claiming another harness owns the
// session.
test("the Antigravity skill requires the harness-check ancestry gate", async () => {
  const home = await makeHome();
  const antigravity = await targetPaths("antigravity", home);
  const skill = antigravity.files.find((file) => file.path.endsWith("SKILL.md")).content;
  expect(skill).toContain("/agent-loop");
  const instructions = join(PACKAGE_ROOT, "docs", "orchestrator-instructions.md");
  expect(skill).toContain(`Read \`${instructions.replaceAll("\\", "/")}\``);
  expect(skill).toContain(gateCommand("antigravity"));
  expect(skill).not.toContain("agent-loop harness-check");
  expect(skill).toContain(`\`agent-loop\` command in the instructions as \`${cliInvocation()}\``);
  expect(skill).toContain("exits 3");
  expect(skill).toContain("found no harness ancestor");
  expect(skill).toContain("ANTIGRAVITY_CONVERSATION_ID");
});

// Usefulness: verifies the packaging contract — every rendered target resolves
// inside the installed package and no template placeholder survives, so a
// registry install points at real files.
test("rendered targets carry absolute package paths and no placeholders", async () => {
  const renderHome = join(tmpdir(), "agent-loop-render-home");
  for (const harness of HARNESS_ORDER) {
    const targets = await targetPaths(harness, renderHome);
    const texts = [
      ...targets.files.map((file) => file.content),
      ...targets.settings.map((settings) => JSON.stringify(settings.entry)),
    ];
    for (const text of texts) {
      expect(text, harness).not.toMatch(/__AGENT_LOOP_/);
    }
    for (const file of targets.files) {
      expect(file.path.startsWith(renderHome), file.path).toBe(true);
    }
  }

  const claude = await targetPaths("claude", renderHome);
  expect(claude.files[0].content).toContain(PACKAGE_ROOT.replaceAll("\\", "/"));
  expect(claude.settings[0].entry.hooks[0].command).toContain(
    join(PACKAGE_ROOT, "src", "hook", "parent-guard.mjs"),
  );

  const opencode = await targetPaths("opencode", renderHome);
  expect(opencode.files[0].content).toContain("file:///");
  expect(opencode.files[0].content).toContain("opencode-plugin.mjs");

  const copilotHome = join(tmpdir(), "agent-loop-copilot-home");
  const copilot = await targetPaths("copilot", renderHome, { copilotHome });
  expect(copilot.files[0].path.startsWith(copilotHome)).toBe(true);
  expect(JSON.parse(copilot.files[0].content).hooks.PreToolUse[0].args[0]).toBe(
    join(PACKAGE_ROOT, "src", "hook", "copilot-parent-guard.mjs"),
  );
});

// Usefulness: verifies the #2323 rendering. A POSIX backslash root renders
// bootstrap commands, and on macOS an OpenCode plugin that imports through the root alias.
test("POSIX package roots with backslashes render bootstrap paths", async () => {
  const templateDir = join(PACKAGE_ROOT, "src/install/templates");
  for (const root of ["/opt/we\\ird/pkg", "/opt/we\\\\ird/pkg"]) {
    const options = {
      home: PACKAGE_ROOT,
      packageRoot: root,
      copilotHome: join(tmpdir(), "agent-loop-copilot-backslash-home"),
      platform: "linux",
      templateDir,
    };
    const claude = await buildTargets("claude", options);
    const codex = await buildTargets("codex", options);
    const antigravity = await buildTargets("antigravity", options);
    const opencode = await buildTargets("opencode", { ...options, platform: "darwin" });
    const copilot = await buildTargets("copilot", options);

    const guard = posix.join(root, "src/hook/parent-guard.bootstrap.cjs");
    expect(parsePosixCommand(claude.settings[0].entry.hooks[0].command), root).toBe(guard);
    expect(parsePosixCommand(codex.settings[0].entry.hooks[0].command), root).toBe(guard);
    if (root === "/opt/we\\ird/pkg") {
      // A lone backslash stays literal inside the POSIX double-quoted command.
      expect(claude.settings[0].entry.hooks[0].command, root).toBe(`node "${guard}"`);
    }

    for (const targets of [claude, codex, antigravity]) {
      const skill = targets.files.find((file) => file.path.endsWith("SKILL.md")).content;
      expect(parsePosixCommand(skillCliCommand(skill)), root).toBe(
        posix.join(root, "src/cli.bootstrap.cjs"),
      );
    }

    expect(pluginInstructionsPath(opencode.files[0].content), root).toBe(
      posix.join(root, "docs/orchestrator-instructions.md"),
    );
    expect(opencode.files[0].content, root).not.toContain("%5C");
    expect(opencode.files[0].content, root).toContain("aliasPath(packageRoot)");
    expect(JSON.parse(copilot.files[0].content).hooks.PreToolUse[0].args[0], root).toBe(
      posix.join(root, "src/hook/copilot-parent-guard.bootstrap.cjs"),
    );
    const shim = antigravity.files.find((file) =>
      file.path.endsWith("agent-loop-antigravity-parent-guard.mjs"),
    ).content;
    expect(shim, root).toContain("antigravity-parent-guard.bootstrap.cjs");
    expect(shim, root).not.toContain("__AGENT_LOOP_");
  }
});

/** The value that POSIX `sh` gives the double-quoted word of a `node "<path>"` command. */
function parsePosixCommand(command) {
  const quoted = command.slice("node ".length);
  expect(quoted.startsWith('"') && quoted.endsWith('"')).toBe(true);
  let value = "";
  for (let i = 1; i < quoted.length - 1; i += 1) {
    const char = quoted[i];
    const next = quoted[i + 1];
    if (char === "\\" && ["$", "`", '"', "\\"].includes(next)) {
      value += next;
      i += 1;
    } else {
      value += char;
    }
  }
  return value;
}

/** The `node "<path>"` command in the rendered skill's harness-check line. */
function skillCliCommand(skill) {
  const match = skill.match(/node "(?:[^"\\]|\\.)*" harness-check/);
  expect(match).not.toBeNull();
  return match[0].slice(0, -" harness-check".length);
}

/** The value of the instructions string literal that the OpenCode plugin holds. */
function pluginInstructionsPath(plugin) {
  const line = plugin.split("\n").find((text) => text.includes("instructionsPath:"));
  expect(line).toBeDefined();
  return JSON.parse(
    line
      .slice(line.indexOf(":") + 1)
      .trim()
      .replace(/,$/, ""),
  );
}

// Usefulness: verifies the #751 acceptance — the one shared harness-check paragraph renders into
// each skill with that harness's id, label, and session variable, so the three entry points keep
// their exact check text (line wrapping aside) from one source.
test.each([
  [
    "claude",
    "Claude Code",
    "Do not use `${CLAUDE_SESSION_ID}` to make this decision, because a foreign harness leaves the literal in place and a nested harness inherits the value.",
  ],
  [
    "codex",
    "Codex CLI",
    "Do not use `CODEX_THREAD_ID` to make this decision, because a nested harness inherits it.",
  ],
  [
    "antigravity",
    "Antigravity CLI",
    "Do not use `ANTIGRAVITY_CONVERSATION_ID` to make this decision, because a nested harness inherits it.",
  ],
])("the %s skill renders the shared harness-check paragraph", async (harness, label, closing) => {
  const home = await makeHome();
  const targets = await targetPaths(harness, home);
  const skill = targets.files.find((file) => file.path.endsWith("SKILL.md")).content;
  const expected =
    `Before the \`role\` init dispatch call and before a \`batch start\` command, run ` +
    `\`${gateCommand(harness)}\`. It exits 0 only when the ` +
    `nearest harness process above this shell is ${label}. If it exits 3, stop and report that ` +
    "another harness owns the session; do not start a run. If it exits with any other non-zero " +
    "code, stop and report that the check could not run or found no harness ancestor, which is " +
    `distinct from a harness refusal. ${closing}`;
  expect(skill.replace(/\s+/g, " ")).toContain(expected);
  expect(skill).not.toContain("{{HARNESS_CHECK");
});

// Usefulness: verifies #2062 acceptance — a batch request runs one `batch start`
// command and never a `role` init, so the rendered skill text scopes the session id
// to `role` init, names the batch case, and runs the harness check before
// `batch start` too. The shared entry-point prompt carries the same scope.
test("the entry points name the batch case for the session id and the harness check", async () => {
  const home = await makeHome();
  const batchLine =
    "A batch request runs one `batch start` command, which takes no `--parent-session`";
  for (const harness of ["claude", "codex", "antigravity"]) {
    const skill = (await targetPaths(harness, home)).files.find((file) =>
      file.path.endsWith("SKILL.md"),
    ).content;
    const text = skill.replace(/\s+/g, " ");
    expect(text, harness).toContain(batchLine);
    expect(text, harness).toContain(
      "Before the `role` init dispatch call and before a `batch start` command, run",
    );
  }
  const promptLine = parentInstructionParts({
    harnessName: "OpenCode",
    instructionsPath: "docs/orchestrator-instructions.md",
    sessionId: "ses_test",
    task: "Task.",
  }).at(-1);
  expect(promptLine).toContain("on the `role` init dispatch call");
  expect(promptLine).toContain(batchLine);
});

// Usefulness: verifies the #808 acceptance — the Codex and Antigravity skills render the session-channel
// paragraph from one source, so only the variable name differs and the "absent" sentence has one wording.
test.each([
  ["codex", "CODEX_THREAD_ID"],
  ["antigravity", "ANTIGRAVITY_CONVERSATION_ID"],
])("the %s skill renders the shared session-channel paragraph", async (harness, variable) => {
  const home = await makeHome();
  const targets = await targetPaths(harness, home);
  const skill = targets.files.find((file) => file.path.endsWith("SKILL.md")).content;
  const expected =
    `Use the invocation text as the task and role settings. Before the \`role\` init dispatch call, verify ` +
    `that the active shell has \`${variable}\`. Do not print its value. In PowerShell, pass ` +
    `\`$env:${variable}\` as \`--parent-session\`. Set \`$worktree = (Get-Location).Path\` and pass ` +
    "`--cwd $worktree`. Do not embed `$PWD` in POSIX-style quotes. In POSIX shells, pass " +
    `\`--cwd "$PWD"\` and \`$${variable}\`. If the variable is absent, report the missing session ` +
    "channel and do not start the run. A batch request runs one `batch start` command, which takes no " +
    "`--parent-session`; pass no session id there.";
  expect(skill.replace(/\s+/g, " ")).toContain(expected);
  expect(skill).not.toContain("{{SESSION_CHANNEL");
});

// Usefulness: verifies the #840 acceptance — the rendered paragraph boundaries around the session-channel
// text match the earlier rendering for each harness (Codex splits it in two; Antigravity keeps one), so a
// wrapping change cannot merge or split paragraphs.
test.each([
  ["codex", "CODEX_THREAD_ID", 2],
  ["antigravity", "ANTIGRAVITY_CONVERSATION_ID", 1],
])(
  "the %s skill keeps its session-channel paragraph boundaries",
  async (harness, variable, count) => {
    const home = await makeHome();
    const targets = await targetPaths(harness, home);
    const skill = targets.files.find((file) => file.path.endsWith("SKILL.md")).content;
    const paragraphs = skill
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.replace(/\s+/g, " ").trim());
    const start = paragraphs.findIndex((paragraph) =>
      paragraph.startsWith("Use the invocation text"),
    );
    const end = paragraphs.findIndex((paragraph) =>
      paragraph.endsWith("pass no session id there."),
    );
    expect(start).toBeGreaterThan(0);
    expect(end - start + 1).toBe(count);
    if (count === 2) {
      expect(paragraphs[start].endsWith("Do not print its value.")).toBe(true);
      expect(paragraphs[end].startsWith("In PowerShell, pass")).toBe(true);
    }
    expect(paragraphs[start]).toContain(`\`${variable}\``);
  },
);

// Usefulness: verifies the Muse parent-harness contract — the skill sits in the Muse
// config directory with model invocation disabled and the shared gates, and the guard
// entry targets every built-in Muse file-edit tool with the shared parent guard.
test("the Muse skill and guard entry render with the shared gates", async () => {
  const home = await makeHome();
  const xdg = join(home, "xdg-config");
  const targets = await targetPaths("muse", home, { xdgConfigHome: xdg });
  const skillFile = targets.files.find((file) => file.path.endsWith("SKILL.md"));
  expect(skillFile.path).toBe(join(xdg, "muse", "skills", "agent-loop", "SKILL.md"));
  const skill = skillFile.content;
  expect(skill).toContain("name: agent-loop");
  expect(skill).toContain("disable-model-invocation: true");
  expect(skill).toContain(gateCommand("muse"));
  expect(skill).not.toContain("agent-loop harness-check");
  expect(skill).not.toContain("{{");
  expect(skill).toContain(`\`agent-loop\` command in the instructions as \`${cliInvocation()}\``);
  const text = skill.replace(/\s+/g, " ");
  expect(text).toContain(
    `Before the \`role\` init dispatch call and before a \`batch start\` command, run ` +
      `\`${gateCommand("muse")}\`. It exits 0 only when the ` +
      "nearest harness process above this shell is Muse Code.",
  );
  expect(text).toContain("Do not use `MUSE_SESSION_ID` to make this decision");
  expect(text).toContain(
    "Use the invocation text as the task and role settings. Before the `role` init dispatch call, verify " +
      "that the active shell has `MUSE_SESSION_ID`. Do not print its value. In PowerShell, pass " +
      "`$env:MUSE_SESSION_ID` as `--parent-session`.",
  );

  const settings = targets.settings[0];
  expect(settings.path).toBe(join(xdg, "muse", "settings.json"));
  expect(settings.locator).toEqual({ kind: "array", path: ["hooks", "PreToolUse"] });
  expect(settings.entry.matcher.split("|")).toEqual(["write_file", "edit_file"]);
  expect(settings.entry.hooks[0].type).toBe("command");
  const guardPath = join(PACKAGE_ROOT, "src", "hook", "parent-guard.mjs");
  const command = settings.entry.hooks[0].command;
  const source = museLoaderSource(command);
  if (source === null) {
    expect(command).toContain(guardPath);
  } else {
    expect(source).toContain(pathToFileURL(guardPath).href);
  }
});

// Usefulness: verifies a Muse hook command on Windows carries no double quote, because
// cmd.exe /C passes an inner quote as a literal argument character; a spaced path takes the
// quote-free loader and an unspaced path stays a plain command.
test("Muse Windows hook commands avoid double quotes for plain and spaced paths", async () => {
  const home = await makeHome();
  const templateDir = join(PACKAGE_ROOT, "src", "install", "templates");
  const spaced = await buildTargets("muse", {
    home,
    packageRoot: join(home, "pkg root"),
    xdgConfigHome: join(home, "xdg"),
    platform: "win32",
    templateDir,
  });
  const spacedCommand = spaced.settings[0].entry.hooks[0].command;
  expect(spacedCommand).not.toContain('"');
  expect(spacedCommand).toMatch(/^node /);

  const plain = await buildTargets("muse", {
    home,
    packageRoot: PACKAGE_ROOT,
    xdgConfigHome: join(home, "xdg"),
    platform: "win32",
    templateDir,
  });
  const plainCommand = plain.settings[0].entry.hooks[0].command;
  expect(plainCommand).not.toContain('"');
  expect(plainCommand).toMatch(/^node /);
});

// Usefulness: verifies the Muse POSIX hook command passes every special runs-root spelling to the
// guard as one exact argument, through a real sh parse of all paths in one process.
test.skipIf(!hasSh)(
  "Muse POSIX hook command shell-quotes every special runs root path",
  async () => {
    const home = await makeHome();
    const templateDir = join(PACKAGE_ROOT, "src/install/templates");
    const special = [
      "$HOME/muse-runs",
      "`echo injected`/runs",
      'quote"runs',
      "trailing\\",
      "single'quote/runs",
      "space runs",
    ];
    const saved = process.env.AGENT_LOOP_RUNS_ROOT;
    const commands = [];
    const expected = [];
    try {
      for (const runsRoot of special) {
        process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
        expected.push(rootPath("runs"));
        const targets = await buildTargets("muse", {
          home,
          packageRoot: PACKAGE_ROOT,
          xdgConfigHome: join(home, "xdg"),
          platform: "linux",
          templateDir,
        });
        commands.push(targets.settings[0].entry.hooks[0].command);
      }
    } finally {
      if (saved === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
      else process.env.AGENT_LOOP_RUNS_ROOT = saved;
    }
    const script = ["node() { printf 'ARG:<%s>\\n' \"$@\"; }", ...commands].join("\n");
    const result = await execa("sh", ["-c", script], { reject: false, all: true });
    expect(result.exitCode, result.all).toBe(0);
    const args = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("ARG:<"))
      .map((line) => line.slice("ARG:<".length, -1));
    const actualRoots = args.filter((_, index) => index % 2 === 1);
    expect(actualRoots).toEqual(expected);
  },
);

// Usefulness: verifies a default Muse install with AGENT_LOOP_RUNS_ROOT unset embeds the same
// default runs root that the CLI resolves at run time.
test("a default Muse hook command embeds the default runs root the CLI resolves", async () => {
  const saved = process.env.AGENT_LOOP_RUNS_ROOT;
  try {
    delete process.env.AGENT_LOOP_RUNS_ROOT;
    const home = await makeHome();
    const targets = await targetPaths("muse", home, { xdgConfigHome: join(home, "xdg") });
    const command = targets.settings[0].entry.hooks[0].command;
    const source = museLoaderSource(command);
    if (source === null) {
      expect(command).toContain(statePaths().root);
    } else {
      expect(source).toContain(JSON.stringify(statePaths().root));
    }
  } finally {
    if (saved === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = saved;
  }
});

// Usefulness: verifies XDG_CONFIG_HOME is honored only when it is a usable absolute path,
// so unset, empty, and relative values resolve to the home fallback the installer records.
test("the Muse config home falls back to ~/.config for unset, empty, and relative XDG_CONFIG_HOME", async () => {
  const home = await makeHome();
  for (const xdgConfigHome of [undefined, "", "relative-config"]) {
    const targets = await targetPaths("muse", home, { xdgConfigHome });
    expect(targets.files[0].path, String(xdgConfigHome)).toBe(
      join(home, ".config", "muse", "skills", "agent-loop", "SKILL.md"),
    );
    expect(targets.settings[0].path, String(xdgConfigHome)).toBe(
      join(home, ".config", "muse", "settings.json"),
    );
  }
});
