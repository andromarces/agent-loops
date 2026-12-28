// Install targets per harness. `buildTargets` declares the files each harness
// creates and the one settings entry it owns, resolved against the installed
// package. `src/install/templates/` holds the entry point and guard files. The
// Antigravity entry comes from `templates/antigravity/hooks.json`, and
// `buildTargets` adds its matcher from `ANTIGRAVITY_GUARDED_TOOLS`.
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { ANTIGRAVITY_GUARDED_TOOLS } from "../hook/antigravity-guarded-tools.mjs";
import { HARNESS_META } from "../lib/harnesses.mjs";
import { rootPath } from "../lib/root-pins.mjs";

// Windows commands use forward slashes. POSIX keeps a literal backslash, which is a name
// character and not a separator there.
function forwardSlashes(path, platform) {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function realPackageRoot(packageRoot, platform) {
  if (platform !== process.platform) return packageRoot;
  try {
    return realpathSync(packageRoot);
  } catch {
    return packageRoot;
  }
}

/**
 * The reason that `install` refuses the OpenCode harness for `packageRoot`, or null. The root is
 * refused when its path or its real path holds a backslash and the platform has no alias form:
 * `darwin` has `/.vol`, and on `win32` a backslash is a separator.
 * @param {string} packageRoot
 * @param {NodeJS.Platform} [platform]
 */
export function opencodeRootRefusal(packageRoot, platform = process.platform) {
  if (platform === "darwin" || platform === "win32") return null;
  // The host file system resolves the real path, whichever platform the rule applies to.
  const spellings = [packageRoot, realPackageRoot(packageRoot, process.platform)];
  if (!spellings.some((root) => root.includes("\\"))) return null;
  return (
    `Refusing to install: the package root ${packageRoot} or its real path holds a backslash, ` +
    "and OpenCode cannot load the plugin from such a root on this platform. Move the package " +
    "to a path with no backslash, or select the other harnesses, then run install again."
  );
}

// A path inside a shell double-quoted word. POSIX consumes a backslash only before `$`, a
// backtick, `"`, a backslash, or a newline; the installer refuses all but the backslash. A lone
// backslash therefore stays literal, and a run of two or more doubles so every backslash
// survives the pair rule. Windows keeps its separators.
function shellPath(path, platform) {
  return platform === "win32"
    ? path
    : path.replace(/\\{2,}/g, (run) => "\\".repeat(run.length * 2));
}

function nodeCommand(path, platform, args = []) {
  const words = [path, ...args].map((value) => `"${shellPath(value, platform)}"`);
  return `node ${words.join(" ")}`;
}

// A POSIX shell single-quoted word: every byte is literal, and an embedded single quote closes
// the word, adds an escaped quote, and reopens it. A trailing backslash, dollar sign, backtick,
// or double quote therefore stays part of the argument.
function posixShellWord(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The contents of a JavaScript string literal, escapes included but without its quotes. */
const javascriptStringContents = (value) => JSON.stringify(value).slice(1, -1);

async function template(templateDir, ...segments) {
  return readFile(join(templateDir, ...segments), "utf8");
}

// The session variable that the shared harness-check paragraph tells a skill not to trust, and why.
const SESSION_CHANNEL = {
  claude: {
    variable: "${CLAUDE_SESSION_ID}",
    reason: "a foreign harness leaves the literal in place and a nested harness inherits the value",
  },
  codex: {
    variable: "CODEX_THREAD_ID",
    reason: "a nested harness inherits it",
    // Codex renders the paragraph as two; Antigravity keeps one.
    paragraphBreak: "\n\n",
  },
  antigravity: {
    variable: "ANTIGRAVITY_CONVERSATION_ID",
    reason: "a nested harness inherits it",
    paragraphBreak: "\n",
  },
  muse: {
    variable: "MUSE_SESSION_ID",
    reason: "a nested harness inherits it",
    paragraphBreak: "\n",
  },
};

// A usable XDG_CONFIG_HOME is a non-empty absolute path. A relative value is ignored per the
// XDG Base Directory specification, and the caller falls back to ~/.config.
function usableXdgConfigHome(value, platform) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const pathApi = platform === "win32" ? win32 : posix;
  return pathApi.isAbsolute(value) ? value : null;
}

function claudeEntry(guardPath, platform) {
  return {
    matcher: "Edit|Write|MultiEdit|NotebookEdit",
    hooks: [{ type: "command", command: nodeCommand(guardPath, platform), timeout: 10 }],
  };
}

// Windows Muse hook commands run through cmd.exe /C with the command wrapped in quotes,
// which turns an inner double quote into a literal character of the argument. A plain path
// without a space or cmd metacharacter therefore stays unquoted; any other path uses a
// quote-free Node loader with the guard path and runs root encoded in a base64 argument.
const SIMPLE_WINDOWS_ARGUMENT = new RegExp("^[A-Za-z0-9_.:\\\\/-]+$");

function museGuardCommand(guardPath, platform, runsRoot) {
  if (platform !== "win32") {
    return `${nodeCommand(guardPath, platform)} ${posixShellWord(runsRoot)}`;
  }
  if (SIMPLE_WINDOWS_ARGUMENT.test(guardPath) && SIMPLE_WINDOWS_ARGUMENT.test(runsRoot)) {
    return `node ${guardPath} ${runsRoot}`;
  }
  const source =
    `process.env.AGENT_LOOP_RUNS_ROOT=${JSON.stringify(runsRoot)};` +
    `import(${JSON.stringify(pathToFileURL(guardPath).href)})`;
  const encoded = Buffer.from(source, "utf8").toString("base64");
  return `node -e eval(Buffer.from(process.argv[1],'base64').toString()) ${encoded}`;
}

function museEntry(guardPath, platform, runsRoot) {
  return {
    matcher: "write_file|edit_file",
    hooks: [
      {
        type: "command",
        command: museGuardCommand(guardPath, platform, runsRoot),
        timeout: 10,
      },
    ],
  };
}

function codexEntry(guardPath, platform) {
  return {
    matcher: "^apply_patch$",
    hooks: [
      {
        type: "command",
        command: nodeCommand(guardPath, platform),
        timeout: 10,
        statusMessage: "Checking parent orchestration guard",
      },
    ],
  };
}

// Builds the skill note; Claude and Codex differ only in the discovery sentences and harness.
const skillNote = (discovery, command, label) =>
  `${discovery} The skill sets \`metadata.opencode/autoinvoke: false\`, so OpenCode drops it ` +
  "from the model's skill list and the OpenCode plugin command owns /agent-loop. The skill " +
  `also runs the installed CLI by absolute path with \`harness-check ${command}\`. It starts ` +
  `only when the nearest harness above the shell is ${label}. It stops for any other ` +
  "harness, and when the check cannot run or finds no harness ancestor.";

/**
 * Builds the full target list for one harness.
 * @param {string} harness
 * @param {{ home: string, packageRoot: string, copilotHome?: string, xdgConfigHome?: string, platform?: NodeJS.Platform, templateDir?: string }} options
 * @returns {Promise<{ files: Array<{path: string, content: string}>, settings: Array<{path: string, locator: object, entry: object}>, notes: Array<{path: string, dryRun: boolean, detail: string}> }>}
 */
export async function buildTargets(
  harness,
  { home, packageRoot, copilotHome, xdgConfigHome, platform = process.platform, templateDir },
) {
  const pathApi = platform === "win32" ? win32 : posix;
  const needsBootstrap =
    platform !== "win32" && realPackageRoot(packageRoot, platform).includes("\\");
  const templates = templateDir ?? pathApi.join(packageRoot, "src/install/templates");
  const instructions = pathApi.join(packageRoot, "docs/orchestrator-instructions.md");
  const guardPath = pathApi.join(
    packageRoot,
    needsBootstrap ? "src/hook/parent-guard.bootstrap.cjs" : "src/hook/parent-guard.mjs",
  );
  // The absolute invocation works from Git Bash and PowerShell alike, where the
  // bare `agent-loop` command is absent or resolves only to a Windows `.cmd`
  // shim. Bash does not resolve that shim, so a PATH lookup would report a
  // missing command and the skill would misread it as a harness refusal.
  const cli = nodeCommand(
    forwardSlashes(
      pathApi.join(packageRoot, needsBootstrap ? "src/cli.bootstrap.cjs" : "src/cli.mjs"),
      platform,
    ),
    platform,
  );
  const files = [];
  const settings = [];
  const notes = [];

  const renderSkillPaths = (text) =>
    text
      .replaceAll("{{AGENT_LOOP_INSTRUCTIONS}}", forwardSlashes(instructions, platform))
      .replaceAll("__AGENT_LOOP_CLI__", cli);
  // The plugin holds the instructions path in a JavaScript string literal, so the
  // value is escaped for that context rather than quoted as a shell word.
  const renderPluginPaths = (text) =>
    text.replaceAll(
      "{{AGENT_LOOP_INSTRUCTIONS}}",
      javascriptStringContents(forwardSlashes(instructions, platform)),
    );

  // Renders the skill template of the current harness into `<skillsDir>/agent-loop/SKILL.md`.
  // The shared harness-check and session-channel paragraphs fill `{{HARNESS_CHECK}}` and
  // `{{SESSION_CHANNEL}}` before the path placeholders resolve. Only a skill harness reads them.
  const addSkill = async (skillsDir) => {
    const { variable, reason, paragraphBreak } = SESSION_CHANNEL[harness];
    const renderParagraph = (text) =>
      text
        .replaceAll("{{HARNESS_ID}}", harness)
        .replaceAll("{{HARNESS_LABEL}}", HARNESS_META[harness].label)
        .replaceAll("{{SESSION_VAR}}", variable)
        .replaceAll("{{SESSION_VAR_REASON}}", reason)
        .replaceAll("{{SESSION_BREAK}}", paragraphBreak)
        .trimEnd();
    const skill = await template(templates, harness, "skills", "agent-loop", "SKILL.md");
    const harnessCheck = renderParagraph(await template(templates, "harness-check.md"));
    const sessionChannel = skill.includes("{{SESSION_CHANNEL}}")
      ? renderParagraph(await template(templates, "session-channel.md"))
      : "";
    files.push({
      path: join(skillsDir, "agent-loop", "SKILL.md"),
      content: renderSkillPaths(
        skill
          .replaceAll("{{HARNESS_CHECK}}", harnessCheck)
          .replaceAll("{{SESSION_CHANNEL}}", sessionChannel),
      ),
    });
  };

  if (harness === "claude") {
    const skillsDir = join(home, ".claude", "skills");
    await addSkill(skillsDir);
    const entry = claudeEntry(guardPath, platform);
    settings.push({
      path: join(home, ".claude", "settings.json"),
      locator: {
        kind: "array",
        path: ["hooks", "PreToolUse"],
      },
      entry,
    });
    notes.push({
      path: skillsDir,
      dryRun: false,
      detail: skillNote(
        "OpenCode also discovers ~/.claude/skills, so it lists the Claude skill to the model.",
        "claude",
        "Claude Code",
      ),
    });
  } else if (harness === "codex") {
    const skillsDir = join(home, ".agents", "skills");
    const hooksFile = join(home, ".codex", "hooks.json");
    await addSkill(skillsDir);
    files.push({
      path: join(skillsDir, "agent-loop", "agents", "openai.yaml"),
      content: await template(templates, "codex", "skills", "agent-loop", "agents", "openai.yaml"),
    });
    const entry = codexEntry(guardPath, platform);
    settings.push({
      path: hooksFile,
      locator: {
        kind: "array",
        path: ["hooks", "PreToolUse"],
      },
      entry,
    });
    notes.push(
      {
        path: hooksFile,
        dryRun: true,
        detail:
          "The agent-loop parent guard stays inactive in Codex until the hook is trusted. " +
          "The hook is the PreToolUse entry in ~/.codex/hooks.json with the status message " +
          '"Checking parent orchestration guard". Its command runs parent-guard.mjs. ' +
          "Run /hooks in Codex. " +
          "Trust that entry. " +
          "A changed hook command needs a new trust step.",
      },
      {
        path: skillsDir,
        dryRun: false,
        detail: skillNote(
          "The Codex skill lives in the shared ~/.agents/skills directory, which GitHub Copilot CLI and OpenCode also discover.",
          "codex",
          "Codex CLI",
        ),
      },
    );
  } else if (harness === "opencode") {
    const pluginPath = join(home, ".config", "opencode", "plugins", "parent-guard.ts");
    if (needsBootstrap) {
      const plugin = await template(templates, "opencode", "plugins", "parent-guard-bootstrap.ts");
      files.push({
        path: pluginPath,
        content: plugin
          .replaceAll("{{AGENT_LOOP_ROOT}}", javascriptStringContents(packageRoot))
          .replaceAll(
            "{{AGENT_LOOP_INSTRUCTIONS}}",
            javascriptStringContents(forwardSlashes(instructions, platform)),
          ),
      });
    } else {
      const plugin = await template(templates, "opencode", "plugins", "parent-guard.ts");
      files.push({
        path: pluginPath,
        content: renderPluginPaths(plugin)
          .replaceAll(
            "__AGENT_LOOP_PLUGIN_URL__",
            pathToFileURL(pathApi.join(packageRoot, "src/hook/opencode-plugin.mjs")).href,
          )
          .replaceAll(
            "__AGENT_LOOP_GUARD_URL__",
            pathToFileURL(pathApi.join(packageRoot, "src/hook/decision.mjs")).href,
          ),
      });
    }
  } else if (harness === "muse") {
    const configHome = usableXdgConfigHome(xdgConfigHome, platform) ?? join(home, ".config");
    const museHome = join(configHome, "muse");
    await addSkill(join(museHome, "skills"));
    settings.push({
      path: join(museHome, "settings.json"),
      locator: {
        kind: "array",
        path: ["hooks", "PreToolUse"],
      },
      entry: museEntry(guardPath, platform, rootPath("runs")),
    });
  } else if (harness === "copilot") {
    const hook = JSON.parse(await template(templates, "copilot", "hooks", "parent-guard.json"));
    // Copilot consumes a flat permissionDecision object, so it runs its own
    // guard script rather than the Claude/Codex hookSpecificOutput shape.
    hook.hooks.PreToolUse[0].args = [
      pathApi.join(
        packageRoot,
        needsBootstrap
          ? "src/hook/copilot-parent-guard.bootstrap.cjs"
          : "src/hook/copilot-parent-guard.mjs",
      ),
    ];
    files.push({
      path: join(copilotHome ?? join(home, ".copilot"), "hooks", "parent-guard.json"),
      content: `${JSON.stringify(hook, null, 2)}\n`,
    });
  } else if (harness === "antigravity") {
    await addSkill(join(home, ".gemini", "antigravity-cli", "skills"));
    const shim = needsBootstrap
      ? (
          await template(
            templates,
            "antigravity",
            "agent-loop-antigravity-parent-guard-bootstrap.mjs",
          )
        ).replaceAll(
          "__AGENT_LOOP_GUARD_PATH__",
          javascriptStringContents(
            pathApi.join(packageRoot, "src/hook/antigravity-parent-guard.bootstrap.cjs"),
          ),
        )
      : (
          await template(templates, "antigravity", "agent-loop-antigravity-parent-guard.mjs")
        ).replaceAll(
          "__AGENT_LOOP_GUARD_URL__",
          pathToFileURL(pathApi.join(packageRoot, "src/hook/antigravity-parent-guard.mjs")).href,
        );
    files.push({
      path: join(home, ".gemini", "config", "agent-loop-antigravity-parent-guard.mjs"),
      content: shim,
    });
    const group = JSON.parse(await template(templates, "antigravity", "hooks.json"));
    const [rule] = group["agent-loop-parent-guard"].PreToolUse;
    group["agent-loop-parent-guard"].PreToolUse[0] = {
      matcher: [...ANTIGRAVITY_GUARDED_TOOLS].join("|"),
      ...rule,
    };
    settings.push({
      path: join(home, ".gemini", "config", "hooks.json"),
      locator: { kind: "key", key: "agent-loop-parent-guard" },
      entry: group["agent-loop-parent-guard"],
    });
  } else {
    throw new Error(`Unsupported harness: ${harness}`);
  }

  return { files, settings, notes };
}
