import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { install, uninstall } from "../../src/install/installer.mjs";
import { manifestPath } from "../../src/install/manifest.mjs";
import { LINK_TYPE, PACKAGE_ROOT, cleanupHomes, makeHome, readText } from "./install-helpers.mjs";

afterEach(cleanupHomes);
afterEach(() => {
  vi.unstubAllEnvs();
});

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
