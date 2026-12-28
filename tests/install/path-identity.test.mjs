import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { pruneEmptyDirs } from "../../src/install/fsutil.mjs";
import { install, uninstall } from "../../src/install/installer.mjs";
import { manifestPath } from "../../src/install/manifest.mjs";
import { LINK_TYPE, PACKAGE_ROOT, cleanupHomes, makeHome, readText } from "./install-helpers.mjs";

afterEach(cleanupHomes);
afterEach(() => {
  vi.unstubAllEnvs();
});

let caseRoot = null;
let caseSkipReason = null;

beforeAll(async () => {
  if (process.platform !== "win32") {
    caseSkipReason = "case-sensitive Windows directory test needs Windows";
    return;
  }
  const base = await mkdtemp(join(tmpdir(), "agent-loop-case-sensitive-"));
  try {
    execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", base, "enable"], {
      stdio: "pipe",
    });
    caseRoot = base;
  } catch (err) {
    const detail = (
      err?.stderr?.toString() ||
      err?.stdout?.toString() ||
      err?.message ||
      String(err)
    ).trim();
    caseSkipReason = `host refused fsutil file setCaseSensitiveInfo <dir> enable: ${detail}`;
    await rm(base, { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (caseRoot !== null) await rm(caseRoot, { recursive: true, force: true });
});

function skipCase(ctx) {
  if (caseSkipReason !== null) {
    ctx.skip(caseSkipReason);
    return true;
  }
  return false;
}

function caseHome() {
  return mkdtemp(join(caseRoot, "home-"));
}

const ORDERS = [
  ["link then target", true],
  ["target then link", false],
];

async function linkedRoots(home) {
  const real = join(home, "real");
  const link = join(home, "link");
  await mkdir(real, { recursive: true });
  await symlink(real, link, LINK_TYPE);
  return { real, link };
}

function installMuse(home, xdgConfigHome, runsRoot) {
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  return install({ harnesses: ["muse"], home, packageRoot: PACKAGE_ROOT, xdgConfigHome });
}

function installCopilot(home, copilotHome) {
  return install({ harnesses: ["copilot"], home, packageRoot: PACKAGE_ROOT, copilotHome });
}

function guardEntries(settings) {
  return (settings.hooks?.PreToolUse ?? []).filter(
    (entry) => entry.matcher === "write_file|edit_file",
  );
}

function commandSource(command) {
  if (!command.startsWith("node -e ")) return command;
  return Buffer.from(command.split(" ").at(-1), "base64").toString("utf8");
}

function showsRoot(command, runsRoot) {
  const source = commandSource(command);
  return source.includes(runsRoot) || source.includes(JSON.stringify(runsRoot));
}

test.each(ORDERS)(
  "Muse skill restores prior bytes after reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const xdgReal = join(real, "config");
    const xdgLink = join(link, "config");
    const skillReal = join(xdgReal, "muse", "skills", "agent-loop", "SKILL.md");
    const prior = "prior skill bytes\n";
    await mkdir(dirname(skillReal), { recursive: true });
    await writeFile(skillReal, prior, "utf8");
    const first = linkFirst ? xdgLink : xdgReal;
    const second = linkFirst ? xdgReal : xdgLink;
    const runsRoot = join(home, "runs");

    await installMuse(home, first, runsRoot);
    expect(await readText(skillReal)).not.toBe(prior);
    await installMuse(home, second, runsRoot);
    await uninstall({ home });

    expect(await readText(skillReal)).toBe(prior);
    expect(existsSync(manifestPath(home))).toBe(false);
  },
);

test.each(ORDERS)(
  "Muse skill keeps a user edit and original backup after reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const xdgReal = join(real, "config");
    const xdgLink = join(link, "config");
    const skillReal = join(xdgReal, "muse", "skills", "agent-loop", "SKILL.md");
    const prior = "prior skill bytes\n";
    await mkdir(dirname(skillReal), { recursive: true });
    await writeFile(skillReal, prior, "utf8");
    const first = linkFirst ? xdgLink : xdgReal;
    const second = linkFirst ? xdgReal : xdgLink;
    const runsRoot = join(home, "runs");

    await installMuse(home, first, runsRoot);
    const backupFirst = join(first, "muse", "skills", "agent-loop", "SKILL.md.agent-loops-backup");
    expect(await readText(backupFirst)).toBe(prior);
    await writeFile(skillReal, "user edit bytes\n", "utf8");
    await installMuse(home, second, runsRoot);

    expect(await readText(skillReal)).toBe("user edit bytes\n");
    expect(await readText(backupFirst)).toBe(prior);
    await uninstall({ home });
    expect(await readText(skillReal)).toBe("user edit bytes\n");
  },
);

test.each(ORDERS)(
  "Muse settings restores prior bytes after a changed-runs-root reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const xdgReal = join(real, "config");
    const xdgLink = join(link, "config");
    const settingsReal = join(xdgReal, "muse", "settings.json");
    const prior = `${JSON.stringify(
      {
        theme: "dark",
        hooks: {
          PreToolUse: [{ matcher: "bash", hooks: [{ type: "command", command: "echo other" }] }],
        },
      },
      null,
      2,
    )}\n`;
    await mkdir(dirname(settingsReal), { recursive: true });
    await writeFile(settingsReal, prior, "utf8");
    const first = linkFirst ? xdgLink : xdgReal;
    const second = linkFirst ? xdgReal : xdgLink;
    const runsA = join(home, "runs-a");
    const runsB = join(home, "runs-b");

    await installMuse(home, first, runsA);
    const afterFirst = JSON.parse(await readText(settingsReal));
    expect(guardEntries(afterFirst)).toHaveLength(1);
    expect(showsRoot(guardEntries(afterFirst)[0].hooks[0].command, runsA)).toBe(true);

    await installMuse(home, second, runsB);
    const afterSecond = JSON.parse(await readText(settingsReal));
    expect(guardEntries(afterSecond)).toHaveLength(1);
    expect(showsRoot(guardEntries(afterSecond)[0].hooks[0].command, runsB)).toBe(true);

    await uninstall({ home });
    expect(await readText(settingsReal)).toBe(prior);
    expect(existsSync(manifestPath(home))).toBe(false);
  },
);

test.each(ORDERS)(
  "Muse settings keeps a user edit and original backup after a changed-runs-root reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const xdgReal = join(real, "config");
    const xdgLink = join(link, "config");
    const settingsReal = join(xdgReal, "muse", "settings.json");
    const prior = '{\n  "theme": "dark"\n}\n';
    await mkdir(dirname(settingsReal), { recursive: true });
    await writeFile(settingsReal, prior, "utf8");
    const first = linkFirst ? xdgLink : xdgReal;
    const second = linkFirst ? xdgReal : xdgLink;
    const runsA = join(home, "runs-a");
    const runsB = join(home, "runs-b");

    await installMuse(home, first, runsA);
    const backupFirst = join(first, "muse", "settings.json.agent-loops-backup");
    expect(await readText(backupFirst)).toBe(prior);
    const edited = JSON.parse(await readText(settingsReal));
    edited.userAdded = true;
    await writeFile(settingsReal, `${JSON.stringify(edited, null, 2)}\n`, "utf8");

    await installMuse(home, second, runsB);
    const afterSecond = JSON.parse(await readText(settingsReal));
    expect(afterSecond.userAdded).toBe(true);
    expect(guardEntries(afterSecond)).toHaveLength(1);
    expect(showsRoot(guardEntries(afterSecond)[0].hooks[0].command, runsB)).toBe(true);
    expect(await readText(backupFirst)).toBe(prior);

    await uninstall({ home });
    const afterUninstall = JSON.parse(await readText(settingsReal));
    expect(afterUninstall.theme).toBe("dark");
    expect(afterUninstall.userAdded).toBe(true);
    expect(guardEntries(afterUninstall)).toHaveLength(0);
  },
);

test.each(ORDERS)(
  "Copilot hook restores prior bytes after reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const copilotReal = join(real, "copilot");
    const copilotLink = join(link, "copilot");
    const hookReal = join(copilotReal, "hooks", "parent-guard.json");
    const prior = "prior copilot hook bytes\n";
    await mkdir(dirname(hookReal), { recursive: true });
    await writeFile(hookReal, prior, "utf8");
    const first = linkFirst ? copilotLink : copilotReal;
    const second = linkFirst ? copilotReal : copilotLink;

    await installCopilot(home, first);
    expect(await readText(hookReal)).not.toBe(prior);
    await installCopilot(home, second);
    await uninstall({ home });

    expect(await readText(hookReal)).toBe(prior);
    expect(existsSync(manifestPath(home))).toBe(false);
  },
);

test.each(ORDERS)(
  "Copilot hook keeps a user edit and original backup after reinstall through %s",
  async (_label, linkFirst) => {
    const home = await makeHome();
    const { real, link } = await linkedRoots(home);
    const copilotReal = join(real, "copilot");
    const copilotLink = join(link, "copilot");
    const hookReal = join(copilotReal, "hooks", "parent-guard.json");
    const prior = "prior copilot hook bytes\n";
    await mkdir(dirname(hookReal), { recursive: true });
    await writeFile(hookReal, prior, "utf8");
    const first = linkFirst ? copilotLink : copilotReal;
    const second = linkFirst ? copilotReal : copilotLink;

    await installCopilot(home, first);
    const backupFirst = join(first, "hooks", "parent-guard.json.agent-loops-backup");
    expect(await readText(backupFirst)).toBe(prior);
    await writeFile(hookReal, "user edit copilot\n", "utf8");
    await installCopilot(home, second);

    expect(await readText(hookReal)).toBe("user edit copilot\n");
    expect(await readText(backupFirst)).toBe(prior);
    await uninstall({ home });
    expect(await readText(hookReal)).toBe("user edit copilot\n");
  },
);

for (const mode of ["existing", "empty"]) {
  test(`case-sensitive Windows: Copilot hook Config/config switch with a ${mode} destination`, async (ctx) => {
    if (skipCase(ctx)) return;
    const home = await caseHome();
    const configUpper = join(home, "Config");
    const configLower = join(home, "config");
    const hookUpper = join(configUpper, "hooks", "parent-guard.json");
    const hookLower = join(configLower, "hooks", "parent-guard.json");
    const priorUpper = "upper prior hook\n";
    const priorLower = "lower prior hook\n";
    if (mode === "existing") {
      await mkdir(dirname(hookUpper), { recursive: true });
      await mkdir(dirname(hookLower), { recursive: true });
      await writeFile(hookUpper, priorUpper, "utf8");
      await writeFile(hookLower, priorLower, "utf8");
    }
    expect((await readdir(home)).sort()).toEqual(mode === "existing" ? ["Config", "config"] : []);

    await installCopilot(home, configUpper);
    expect(await readText(hookUpper)).not.toBe(priorUpper);
    if (mode === "existing") expect(await readText(hookLower)).toBe(priorLower);
    else expect(existsSync(hookLower)).toBe(false);
    await installCopilot(home, configLower);
    expect(await readText(hookUpper)).not.toBe(priorUpper);
    expect(await readText(hookLower)).not.toBe(priorLower);

    await uninstall({ home });
    if (mode === "existing") {
      expect(await readText(hookUpper)).toBe(priorUpper);
      expect(await readText(hookLower)).toBe(priorLower);
    } else {
      expect(existsSync(hookUpper)).toBe(false);
      expect(existsSync(hookLower)).toBe(false);
      expect(existsSync(configUpper)).toBe(false);
      expect(existsSync(configLower)).toBe(false);
    }
  });
}

for (const mode of ["existing", "empty"]) {
  test(`case-sensitive Windows: Muse guard and skill Config/config switch with a ${mode} destination`, async (ctx) => {
    if (skipCase(ctx)) return;
    const home = await caseHome();
    const xdgUpper = join(home, "Config");
    const xdgLower = join(home, "config");
    const settingsUpper = join(xdgUpper, "muse", "settings.json");
    const settingsLower = join(xdgLower, "muse", "settings.json");
    const skillUpper = join(xdgUpper, "muse", "skills", "agent-loop", "SKILL.md");
    const skillLower = join(xdgLower, "muse", "skills", "agent-loop", "SKILL.md");
    const priorSettingsUpper = '{\n  "theme": "upper"\n}\n';
    const priorSettingsLower = '{\n  "theme": "lower"\n}\n';
    const priorSkillUpper = "upper prior skill\n";
    const priorSkillLower = "lower prior skill\n";
    if (mode === "existing") {
      await mkdir(dirname(settingsUpper), { recursive: true });
      await mkdir(dirname(settingsLower), { recursive: true });
      await mkdir(dirname(skillUpper), { recursive: true });
      await mkdir(dirname(skillLower), { recursive: true });
      await writeFile(settingsUpper, priorSettingsUpper, "utf8");
      await writeFile(settingsLower, priorSettingsLower, "utf8");
      await writeFile(skillUpper, priorSkillUpper, "utf8");
      await writeFile(skillLower, priorSkillLower, "utf8");
    }
    expect((await readdir(home)).sort()).toEqual(mode === "existing" ? ["Config", "config"] : []);

    const runsA = join(home, "runs-a");
    const runsB = join(home, "runs-b");
    await installMuse(home, xdgUpper, runsA);
    expect(JSON.parse(await readText(settingsUpper)).hooks.PreToolUse).toHaveLength(1);
    const lowerBefore = existsSync(settingsLower) ? JSON.parse(await readText(settingsLower)) : {};
    expect(lowerBefore.hooks).toBeFalsy();
    await installMuse(home, xdgLower, runsB);
    const upperSettings = JSON.parse(await readText(settingsUpper));
    const lowerSettings = JSON.parse(await readText(settingsLower));
    expect(guardEntries(upperSettings)).toHaveLength(1);
    expect(guardEntries(lowerSettings)).toHaveLength(1);
    expect(showsRoot(guardEntries(upperSettings)[0].hooks[0].command, runsA)).toBe(true);
    expect(showsRoot(guardEntries(lowerSettings)[0].hooks[0].command, runsB)).toBe(true);
    expect(await readText(skillUpper)).not.toBe(priorSkillUpper);
    expect(await readText(skillLower)).not.toBe(priorSkillLower);

    await uninstall({ home });
    if (mode === "existing") {
      expect(await readText(settingsUpper)).toBe(priorSettingsUpper);
      expect(await readText(settingsLower)).toBe(priorSettingsLower);
      expect(await readText(skillUpper)).toBe(priorSkillUpper);
      expect(await readText(skillLower)).toBe(priorSkillLower);
    } else {
      expect(existsSync(settingsUpper)).toBe(false);
      expect(existsSync(settingsLower)).toBe(false);
      expect(existsSync(skillUpper)).toBe(false);
      expect(existsSync(skillLower)).toBe(false);
      expect(existsSync(xdgUpper)).toBe(false);
      expect(existsSync(xdgLower)).toBe(false);
    }
  });
}

test("case-sensitive Windows: empty-directory cleanup removes two distinct empty directories", async (ctx) => {
  if (skipCase(ctx)) return;
  const home = await caseHome();
  const upper = join(home, "Config");
  const lower = join(home, "config");
  await mkdir(upper);
  await mkdir(lower);
  expect((await readdir(home)).sort()).toEqual(["Config", "config"]);

  const pruned = await pruneEmptyDirs([upper, lower]);

  expect([...pruned.removed].sort()).toEqual([upper, lower].sort());
  expect(existsSync(upper)).toBe(false);
  expect(existsSync(lower)).toBe(false);
});
